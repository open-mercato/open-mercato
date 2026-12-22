/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '../../backend/utils/apiCall'
import { ConversationShareDialog } from '../ConversationShareDialog'

jest.mock('../../backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('../../backend/utils/useCurrentUserId', () => ({
  useCurrentUserId: () => 'user-current',
}))

const apiCallMock = apiCall as unknown as jest.Mock

describe('<ConversationShareDialog>', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/auth/users')) return { ok: true, result: { items: [] } }
      return { ok: true, result: { participants: [], ownerUserId: null } }
    })
  })

  it('AC-2: encodes the conversation id as a single segment of the participants path', async () => {
    renderWithProviders(
      <ConversationShareDialog open onOpenChange={() => undefined} conversationId="../../auth/users" />,
    )

    await waitFor(() => {
      expect(
        apiCallMock.mock.calls.some(([url]) => String(url).includes('/participants')),
      ).toBe(true)
    })

    const participantsUrls = apiCallMock.mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.includes('/participants'))
    expect(participantsUrls).toEqual([
      '/api/ai_assistant/ai/conversations/..%2F..%2Fauth%2Fusers/participants',
    ])
  })
})
