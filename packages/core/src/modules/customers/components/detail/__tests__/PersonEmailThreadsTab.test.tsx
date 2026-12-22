/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { PersonEmailThreadsTab } from '../PersonEmailThreadsTab'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(), retryLastMutation: jest.fn() }),
}))
jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({ useAppEvent: jest.fn() }))
jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({
  useModuleEnabled: () => mockChannelsEnabled,
}))
jest.mock('../ComposeEmailDialog', () => ({
  ComposeEmailDialog: ({ onSend }: { onSend: (value: unknown) => Promise<void> }) => (
    <button type="button" onClick={() => { void onSend({ to: ['test@example.org'], subject: 'Test', body: 'Hello' }) }}>
      Send test
    </button>
  ),
}))
const mockShareRead = jest.fn()
jest.mock('../PersonEmailShareControl', () => ({
  PersonEmailShareControl: ({ reloadToken }: { reloadToken: string }) => {
    React.useEffect(() => { mockShareRead(reloadToken) }, [reloadToken])
    return null
  },
}))

let mockChannelsEnabled = true

it.each([
  { scenario: 'the viewer cannot manage mailboxes', channelsEnabled: true, canManageMailbox: false },
  { scenario: 'the mailbox module is disabled', channelsEnabled: false, canManageMailbox: true },
])('loads and refreshes threads without mailbox access when $scenario', async ({ channelsEnabled, canManageMailbox }) => {
  mockChannelsEnabled = channelsEnabled
  const mockApiCall = jest.mocked(apiCall)
  mockApiCall.mockReset()
  mockApiCall.mockResolvedValue({
    ok: true,
    result: { threads: [] },
    status: 200,
    cacheStatus: null,
    response: new Response(),
  })

  renderWithProviders(
    <PersonEmailThreadsTab personId="person-1" canCompose={canManageMailbox} canConnectMailbox={canManageMailbox} />,
  )

  const refreshButton = screen.getByRole('button', { name: 'Refresh' })
  await waitFor(() => expect(refreshButton).toBeEnabled())
  fireEvent.click(refreshButton)
  await waitFor(() => expect(refreshButton).toBeEnabled())

  expect(mockApiCall.mock.calls.map(([url]) => url)).toEqual([
    '/api/customers/people/person-1/email-threads',
    '/api/customers/people/person-1/email-threads',
  ])
  expect(screen.queryByRole('link', { name: 'Connect your mailbox' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'New email' })).not.toBeInTheDocument()
})

describe('email reconciliation', () => {
  const mockRead = jest.mocked(apiCall)
  const response = (subject?: string) => ({
    ok: true, status: 200, cacheStatus: null, response: new Response(),
    result: { threads: subject ? [{
      threadKey: subject, subject, participants: [], messageCount: 1,
      messages: [{ id: subject, direction: 'outbound', to: [], bodyText: subject + ' body' }],
    }] : [] },
  })
  const advance = async (ms: number) => {
    await act(async () => { await jest.advanceTimersByTimeAsync(ms) })
  }
  function notifyLinked() {
    const handler = jest.mocked(useAppEvent).mock.calls.find(([event]) => event === 'customers.email.linked')?.[1]
    if (!handler) throw new Error('Missing link listener')
    const notify = handler as () => void
    notify()
  }

  beforeEach(() => {
    jest.useFakeTimers()
    mockChannelsEnabled = true
    mockRead.mockReset()
    jest.mocked(useAppEvent).mockClear()
    mockShareRead.mockClear()
  })

  afterEach(() => { jest.useRealTimers() })

  it('coalesces repeated events into one trailing read and discards late results after navigation', async () => {
    let finish!: (value: ReturnType<typeof response>) => void
    const blocked = new Promise<ReturnType<typeof response>>((resolve) => { finish = resolve })
    mockRead.mockImplementationOnce(() => blocked).mockResolvedValueOnce(response('Fresh'))
    const { rerender } = renderWithProviders(<PersonEmailThreadsTab personId="first" canConnectMailbox={false} />)
    notifyLinked()
    notifyLinked()
    notifyLinked()
    expect(mockRead).toHaveBeenCalledTimes(1)
    finish(response('Older'))
    await advance(10)
    expect(mockRead).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Fresh body')).toBeInTheDocument()

    const delayed = new Promise<ReturnType<typeof response>>((resolve) => { finish = resolve })
    mockRead.mockImplementationOnce(() => delayed).mockResolvedValueOnce(response('Next person'))
    notifyLinked()
    notifyLinked()
    rerender(<PersonEmailThreadsTab personId="second" canConnectMailbox={false} />)
    await advance(10)
    expect(screen.getByText('Next person body')).toBeInTheDocument()
    finish(response('Obsolete'))
    await advance(10)
    expect(screen.queryByText('Obsolete body')).not.toBeInTheDocument()
    expect(mockRead).toHaveBeenCalledTimes(4)
    expect(mockRead.mock.calls[2][1]?.signal?.aborted).toBe(true)
  })

  it('uses one timer after a send and rechecks sharing only after the queued message appears', async () => {
    mockRead.mockResolvedValueOnce(response()) // initial threads
      .mockResolvedValueOnce(response()) // channels
      .mockResolvedValueOnce(response()) // send accepted, no immediate message ID
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(response()) // still waiting for the worker
      .mockResolvedValue(response('Linked'))
    const { unmount } = renderWithProviders(<PersonEmailThreadsTab personId="first" />)
    await advance(10)
    expect(mockShareRead).toHaveBeenCalledTimes(1)
    await act(async () => { fireEvent.click(screen.getByText('Send test')) })
    expect(mockRead.mock.calls[2][0]).toBe('/api/customers/people/first/emails')
    await advance(6010)
    expect(mockShareRead).toHaveBeenCalledTimes(1)
    await advance(3000)
    expect(screen.getByText('Linked body')).toBeInTheDocument()
    expect(mockShareRead).toHaveBeenCalledTimes(2)
    await advance(27000)
    expect(mockRead).toHaveBeenCalledTimes(3 + 12)
    expect(mockShareRead).toHaveBeenCalledTimes(2)
    await advance(20000)
    expect(mockRead).toHaveBeenCalledTimes(3 + 13)
    unmount()
    await advance(20000)
    expect(mockRead).toHaveBeenCalledTimes(3 + 13)
  })
})
