/**
 * @jest-environment jsdom
 */

// Test send never reaches a real provider here: `apiCall` is mocked, so no
// recipient is contacted. The suite pins the request contract the UI relies on
// (an omitted `to` for provider-native channels, a required one for email) and
// that a HTTP 200 carrying `status: 'failed'` is shown as a failure.

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ChannelTestSend } from '../ChannelTestSend'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const dict = require('../../i18n/en.json') as Record<string, string>
  const translate = (key: string, fallback?: string) => dict[key] ?? fallback ?? key
  return { useT: () => translate }
})

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

const apiCallMock = apiCall as jest.MockedFunction<typeof apiCall>
const CHANNEL_ID = '11111111-1111-4111-8111-111111111111'

function lastRequest(): { url: string; init: RequestInit } {
  const call = apiCallMock.mock.calls[apiCallMock.mock.calls.length - 1]
  return { url: call[0] as string, init: call[1] as RequestInit }
}

function clickSend() {
  fireEvent.click(screen.getByRole('button', { name: 'Send test message' }))
}

describe('ChannelTestSend', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
  })

  it('omits the `to` key for a provider-native channel left without a recipient', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { status: 'sent', externalMessageId: 'msg-1' } } as never)
    render(<ChannelTestSend channelId={CHANNEL_ID} recipientFormat="provider-native" />)
    clickSend()
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    const { url, init } = lastRequest()
    expect(url).toBe(`/api/communication_channels/channels/${CHANNEL_ID}/test-send`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({})
    expect(await screen.findByRole('status')).toHaveTextContent('Test message sent.')
  })

  it('sends the trimmed recipient when one is typed on a provider-native channel', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { status: 'sent' } } as never)
    render(<ChannelTestSend channelId={CHANNEL_ID} recipientFormat="provider-native" />)
    fireEvent.change(screen.getByLabelText('Recipient'), { target: { value: '  123456789012345678  ' } })
    clickSend()
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    expect(JSON.parse(lastRequest().init.body as string)).toEqual({ to: '123456789012345678' })
  })

  it('requires a recipient for an email channel and does not call the API without one', async () => {
    render(<ChannelTestSend channelId={CHANNEL_ID} recipientFormat="email" />)
    clickSend()
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter a recipient for the test message.')
    expect(apiCallMock).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Recipient')).toHaveAttribute('aria-invalid', 'true')
  })

  it('sends the typed address for an email channel', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { status: 'sent' } } as never)
    render(<ChannelTestSend channelId={CHANNEL_ID} recipientFormat="email" />)
    fireEvent.change(screen.getByLabelText('Recipient'), { target: { value: 'qa@example.test' } })
    clickSend()
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    expect(JSON.parse(lastRequest().init.body as string)).toEqual({ to: 'qa@example.test' })
  })

  it('renders the provider error instead of a success when a 200 carries status failed', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: { status: 'failed', externalMessageId: null, providerError: 'Unknown Channel' },
    } as never)
    render(<ChannelTestSend channelId={CHANNEL_ID} recipientFormat="provider-native" />)
    clickSend()
    expect(await screen.findByRole('alert')).toHaveTextContent('Test message failed: Unknown Channel')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('falls back to a translated message when a failed 200 carries no provider error', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { status: 'failed' } } as never)
    render(<ChannelTestSend channelId={CHANNEL_ID} recipientFormat="provider-native" />)
    clickSend()
    expect(await screen.findByRole('alert')).toHaveTextContent('The provider refused the test message.')
  })

  it('shows the route error for a non-2xx answer', async () => {
    apiCallMock.mockResolvedValue({
      ok: false,
      status: 409,
      result: { error: "Channel is in status 'error' (not connected)" },
    } as never)
    render(<ChannelTestSend channelId={CHANNEL_ID} recipientFormat="provider-native" />)
    clickSend()
    expect(await screen.findByRole('alert')).toHaveTextContent("Channel is in status 'error' (not connected)")
  })

  it('shows a translated message when the request itself throws', async () => {
    apiCallMock.mockRejectedValue('network down')
    render(<ChannelTestSend channelId={CHANNEL_ID} recipientFormat="provider-native" />)
    clickSend()
    expect(await screen.findByRole('alert')).toHaveTextContent('The test message could not be sent.')
  })

  it('disables the button while a send is in flight', async () => {
    let resolveCall: (value: unknown) => void = () => {}
    apiCallMock.mockReturnValue(new Promise((resolve) => { resolveCall = resolve }) as never)
    render(<ChannelTestSend channelId={CHANNEL_ID} recipientFormat="provider-native" />)
    clickSend()
    const busy = await screen.findByRole('button', { name: 'Sending...' })
    expect(busy).toBeDisabled()
    fireEvent.click(busy)
    expect(apiCallMock).toHaveBeenCalledTimes(1)
    resolveCall({ ok: true, status: 200, result: { status: 'sent' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send test message' })).toBeEnabled())
  })
})
