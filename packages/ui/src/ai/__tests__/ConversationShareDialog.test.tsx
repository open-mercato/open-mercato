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

  it.each([
    '.',
    '..',
    '%2e',
    '%2E',
    '%2e%2e',
    '%2E%2E',
    '%252e%252e',
    '../../auth/users',
    'foo/bar',
    'foo\\bar',
    '',
    '   ',
  ])('rejects unsafe conversationId %p without calling participants or users API', async (conversationId) => {
    const { findByText } = renderWithProviders(
      <ConversationShareDialog open onOpenChange={() => undefined} conversationId={conversationId} />,
    )

    expect(await findByText('Something went wrong.')).toBeInTheDocument()
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('fetches participants for a valid conversationId', async () => {
    const validId = '550e8400-e29b-41d4-a716-446655440000'
    renderWithProviders(
      <ConversationShareDialog open onOpenChange={() => undefined} conversationId={validId} />,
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
      `/api/ai_assistant/ai/conversations/${validId}/participants`,
    ])
  })
})
