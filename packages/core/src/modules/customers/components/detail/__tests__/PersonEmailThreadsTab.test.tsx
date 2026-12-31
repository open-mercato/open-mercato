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
    <button type="button" onClick={() => { void onSend({ userChannelId: 'ch-1', to: ['test@example.org'], subject: 'Test', body: 'Hello' }) }}>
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

it('skips fetching email-threads and share state when canViewThreads is false (#13962)', async () => {
  mockChannelsEnabled = true
  mockShareRead.mockClear()
  const mockApiCall = jest.mocked(apiCall)
  mockApiCall.mockReset()
  mockApiCall.mockResolvedValue({
    ok: true,
    result: { items: [] },
    status: 200,
    cacheStatus: null,
    response: new Response(),
  })

  renderWithProviders(
    <PersonEmailThreadsTab
      personId="person-1"
      canViewThreads={false}
      canCompose
      canConnectMailbox
    />,
  )

  await waitFor(() => {
    expect(screen.getByRole('link', { name: 'Connect your mailbox' })).toBeInTheDocument()
  })

  expect(mockApiCall.mock.calls.map(([url]) => url)).toEqual([
    '/api/communication_channels/me/channels',
  ])
  expect(mockShareRead).not.toHaveBeenCalled()
  expect(screen.queryByText('Failed to load emails')).not.toBeInTheDocument()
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

  it('waits for automatic retries and submits a terminal failure once, without resending the compose form', async () => {
    mockRead.mockImplementation(async (url) => String(url).endsWith('/emails')
      ? { ...response(), result: { messageId: 'message-1', threadId: 'thread-1' } }
      : response())
    renderWithProviders(<PersonEmailThreadsTab personId="first" />)
    await advance(10)
    await act(async () => { fireEvent.click(screen.getByText('Send test')) })
    const notify = async (id: string, extra: Record<string, unknown>) => {
      const handler = jest.mocked(useAppEvent).mock.calls.find(([event]) => event === id)?.[1]
      if (!handler) throw new Error('Missing delivery listener')
      await act(async () => {
        handler({ id, payload: { messageId: 'message-1', ...extra }, timestamp: Date.now(), organizationId: 'org-1' })
      })
    }
    const posts = () => mockRead.mock.calls.filter(([, options]) => options?.method === 'POST')
    await notify('communication_channels.message.delivery_failed', { transient: true })
    expect(screen.getByText('Delivery will retry automatically')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    await notify('communication_channels.message.sent', { retryScheduled: true, deliveryFailureId: 'failure-1' })
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(posts()).toHaveLength(1)
    await notify('communication_channels.message.delivery_failed', {
      retryScheduled: false, transient: true, deliveryFailureId: 'failure-2', partial: true,
    })
    expect(screen.getByText('Some recipients did not receive this email')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(posts()).toHaveLength(2)
    expect(JSON.parse(String(posts()[1][1]?.body))).toEqual({
      userChannelId: 'ch-1', retryMessageId: 'message-1', deliveryFailureId: 'failure-2',
    })
    await notify('communication_channels.message.sent', { retryScheduled: false })
    expect(screen.queryByText('Some recipients did not receive this email')).not.toBeInTheDocument()
  })

  it('shows retry state after the first successful recipient has linked the email', async () => {
    const linked = response('Test')
    Object.assign(linked.result.threads[0].messages[0], {
      messageId: 'message-1', authoredByViewer: true, delivery: { userChannelId: 'ch-1', retryScheduled: true, deliveryFailureId: 'failure-1' },
    })
    mockRead.mockResolvedValue(linked)
    renderWithProviders(<PersonEmailThreadsTab personId="first" />)
    await advance(10)
    expect(screen.getByText('Delivery will retry automatically')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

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
