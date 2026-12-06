/**
 * @jest-environment jsdom
 */

// The channel detail page only offers "Test send" for an active, connected
// channel — the route answers 409 otherwise — and passes the provider's
// recipient format down so a provider-native channel may omit the recipient.

import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import ChannelDetailPage from '../page'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const dict = require('../../../../../i18n/en.json') as Record<string, string>
  const translate = (key: string, fallback?: string) => dict[key] ?? fallback ?? key
  return { useT: () => translate }
})

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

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

function mockDetail(overrides: Record<string, unknown>) {
  apiCallMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/health')) {
      return { ok: true, status: 200, result: { channelId: 'c', providerKey: 'discord', channelType: 'chat', windowHours: 24, totalsLast24h: 0, counts: {}, recentFailures: [] } } as never
    }
    return {
      ok: true,
      status: 200,
      result: {
        id: 'channel-1',
        providerKey: 'discord',
        channelType: 'chat',
        displayName: 'Discord QA',
        externalIdentifier: null,
        capabilities: null,
        isActive: true,
        status: 'connected',
        recipientFormat: 'provider-native',
        ...overrides,
      },
    } as never
  })
}

describe('ChannelDetailPage test send control', () => {
  beforeEach(() => apiCallMock.mockReset())

  it('offers Test send for an active, connected channel', async () => {
    mockDetail({})
    render(<ChannelDetailPage params={{ id: 'channel-1' }} />)
    expect(await screen.findByRole('button', { name: 'Send test message' })).toBeInTheDocument()
    expect(screen.getByLabelText('Recipient')).toHaveAttribute('placeholder', 'Optional')
  })

  it.each([
    ['a channel that is not connected', { status: 'error' }],
    ['an inactive channel', { isActive: false }],
    ['a response without a status', { status: undefined }],
  ])('hides Test send for %s', async (_label, overrides) => {
    mockDetail(overrides)
    render(<ChannelDetailPage params={{ id: 'channel-1' }} />)
    await screen.findByText('Discord QA')
    await waitFor(() => expect(screen.queryByTestId('channel-test-send')).not.toBeInTheDocument())
  })

  it('requires a recipient on an email channel', async () => {
    mockDetail({ providerKey: 'gmail', recipientFormat: 'email' })
    render(<ChannelDetailPage params={{ id: 'channel-1' }} />)
    await screen.findByRole('button', { name: 'Send test message' })
    expect(screen.getByLabelText('Recipient')).toHaveAttribute('placeholder', 'name@example.com')
  })

  it('treats a missing recipientFormat as email', async () => {
    mockDetail({ recipientFormat: undefined })
    render(<ChannelDetailPage params={{ id: 'channel-1' }} />)
    await screen.findByRole('button', { name: 'Send test message' })
    expect(screen.getByLabelText('Recipient')).toHaveAttribute('placeholder', 'name@example.com')
  })
})
