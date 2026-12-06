/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import ConnectTeamsWidget from '../widget.client'

const mockApiCall = jest.fn()
const mockApiCallOrThrow = jest.fn()
const mockScopedHeaders = jest.fn()
const mockFlash = jest.fn()
const mockConfirm = jest.fn()
const mockSurfaceConflict = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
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
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockSurfaceConflict(...args),
}))

const UPDATED_AT = '2026-12-02T10:00:00.000Z'
const CHAT_URL = 'https://teams.microsoft.com/l/chat/0/0?users=28:app'

function connection(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    result: {
      configured: true,
      enabled: true,
      status: 'active',
      linkId: 'link-1',
      displayName: 'Ada Teams',
      linkedAt: UPDATED_AT,
      updatedAt: UPDATED_AT,
      botChatUrl: CHAT_URL,
      ...overrides,
    },
  }
}

function openWidget() {
  renderWithProviders(<ConnectTeamsWidget data={{}} context={{}} />)
  fireEvent.click(screen.getByRole('button', { name: 'Connect Microsoft Teams' }))
}

describe('Connect Microsoft Teams widget', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockConfirm.mockResolvedValue(true)
  })

  it('shows the numbered how-to and bot chat link when not connected', async () => {
    mockApiCall.mockResolvedValue(connection({ status: 'none', linkId: null, updatedAt: null }))
    openWidget()

    expect(await screen.findByTestId('teams-connection-none')).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(4)
    expect(screen.getByRole('link', { name: 'Open chat with the bot' })).toHaveAttribute('href', CHAT_URL)
    expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send test' })).not.toBeInTheDocument()
  })

  it.each([
    ['pending', /not confirmed yet/],
    ['blocked', /blocked messages from the bot/],
    ['uninstalled', /removed from your Teams/],
  ])('shows the %s state with a reconnect path', async (status, message) => {
    mockApiCall.mockResolvedValue(connection({ status }))
    openWidget()

    expect(await screen.findByTestId(`teams-connection-${status}`)).toHaveTextContent(message)
    expect(screen.getByRole('link', { name: 'Open chat with the bot' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send test' })).not.toBeInTheDocument()
  })

  it('explains a disabled integration, hides the how-to and the test button, keeps disconnect', async () => {
    mockApiCall.mockResolvedValue(connection({ enabled: false, botChatUrl: null }))
    openWidget()

    expect(await screen.findByTestId('teams-connection-disabled')).toHaveTextContent(/turned off for your organization/)
    expect(screen.queryByRole('link', { name: 'Open chat with the bot' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send test' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeInTheDocument()
  })

  it('shows a neutral message when the integration is not configured', async () => {
    mockApiCall.mockResolvedValue(connection({ configured: false, status: 'none', botChatUrl: null }))
    openWidget()

    expect(await screen.findByTestId('teams-connection-not-configured')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open chat with the bot' })).not.toBeInTheDocument()
  })

  it('offers a retry when the status cannot be loaded', async () => {
    mockApiCall.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(connection())
    openWidget()

    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Notifications are delivered to Ada Teams.')).toBeInTheDocument()
  })

  it('sends a test message from the active state, also with Ctrl+Enter', async () => {
    mockApiCall.mockImplementation(async (url: string) =>
      url.endsWith('/test') ? { ok: true, status: 200, result: { ok: true } } : connection(),
    )
    openWidget()

    const button = await screen.findByRole('button', { name: 'Send test' })
    fireEvent.keyDown(button, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Test message sent. Check your Teams chat.', 'success'))
    expect(mockApiCall).toHaveBeenCalledWith('/api/channel_teams/me/test', { method: 'POST' })
  })

  it.each([
    [409, { ok: false, result: 'blocked', error: 'Teams blocked messages.' }, 'Teams blocked messages.'],
    [503, { ok: false, result: 'retryable', error: 'Teams is unavailable.' }, 'Teams is unavailable.'],
    [429, { error: 'Too many requests.' }, 'Too many requests.'],
    [502, null, 'The test message could not be sent.'],
  ])('maps a %s test failure to an error flash and reloads the state', async (status, result, message) => {
    mockApiCall.mockImplementation(async (url: string) =>
      url.endsWith('/test') ? { ok: false, status, result } : connection(),
    )
    openWidget()

    fireEvent.click(await screen.findByRole('button', { name: 'Send test' }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(message, 'error'))
    await waitFor(() => expect(mockApiCall.mock.calls.filter(([url]) => url === '/api/channel_teams/me')).toHaveLength(2))
  })

  it('disconnects after confirmation with the optimistic-lock header', async () => {
    mockApiCall.mockResolvedValueOnce(connection()).mockResolvedValue(connection({ status: 'none', updatedAt: null }))
    mockApiCallOrThrow.mockResolvedValue({ ok: true, status: 200, result: { ok: true } })
    openWidget()

    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
    expect(await screen.findByTestId('teams-connection-none')).toBeInTheDocument()
    expect(mockApiCallOrThrow).toHaveBeenCalledWith('/api/channel_teams/me', { method: 'DELETE' }, expect.anything())
    expect(Object.values(mockScopedHeaders.mock.calls[0][0])).toEqual([UPDATED_AT])
    expect(mockFlash).toHaveBeenCalledWith('Microsoft Teams disconnected.', 'success')
  })

  it('does nothing when the confirmation is cancelled', async () => {
    mockApiCall.mockResolvedValue(connection())
    mockConfirm.mockResolvedValue(false)
    openWidget()

    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalled())
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()
  })

  it('surfaces a stale disconnect as a record conflict instead of a flash', async () => {
    const conflict = Object.assign(new Error('stale'), { status: 409 })
    mockApiCall.mockResolvedValue(connection())
    mockApiCallOrThrow.mockRejectedValue(conflict)
    mockSurfaceConflict.mockReturnValue(true)
    openWidget()

    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(mockSurfaceConflict).toHaveBeenCalledWith(conflict, expect.any(Function), expect.anything()))
    expect(mockFlash).not.toHaveBeenCalled()
  })
})
