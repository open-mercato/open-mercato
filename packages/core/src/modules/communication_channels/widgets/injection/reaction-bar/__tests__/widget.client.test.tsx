/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import ReactionBarWidget from '../widget.client'

const mockTranslate = (key: string, fallback?: string, vars?: Record<string, string>) => {
  const base = fallback ?? key
  if (!vars) return base
  return Object.entries(vars).reduce((acc, [k, v]) => acc.replace(`{${k}}`, v), base)
}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

describe('ReactionBarWidget accessibility and toggle state (#10390)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('exposes role="group" on the container and aria-pressed on each reaction toggle button', () => {
    render(
      <ReactionBarWidget
        data={{
          id: 'msg-1',
          _reactions: [
            { emoji: '🔥', count: 2, users: [], reactedByMe: true, myReactionId: 'rx-1' },
            { emoji: '👍', count: 1, users: [], reactedByMe: false, myReactionId: null },
          ],
        }}
        context={{}}
        onDataChange={() => {}}
      />,
    )

    const group = screen.getByRole('group', { name: 'Reactions' })
    expect(group).toBeTruthy()

    const fireBtn = screen.getByRole('button', { name: 'Toggle 🔥 reaction' })
    const thumbBtn = screen.getByRole('button', { name: 'Toggle 👍 reaction' })

    expect(fireBtn.getAttribute('aria-pressed')).toBe('true')
    expect(thumbBtn.getAttribute('aria-pressed')).toBe('false')
  })

  it('updates aria-pressed when toggling a reaction on and off', async () => {
    ;(apiCall as jest.Mock)
      .mockResolvedValueOnce({ ok: true, result: { id: 'rx-new', messageId: 'msg-1', emoji: '👍' } })
      .mockResolvedValueOnce({ ok: true, result: { ok: true } })

    render(
      <ReactionBarWidget
        data={{
          id: 'msg-1',
          _reactions: [
            { emoji: '👍', count: 1, users: [], reactedByMe: false, myReactionId: null },
          ],
        }}
        context={{}}
        onDataChange={() => {}}
      />,
    )

    const thumbBtn = screen.getByRole('button', { name: 'Toggle 👍 reaction' })
    expect(thumbBtn.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(thumbBtn)
    await waitFor(() => expect(thumbBtn.getAttribute('aria-pressed')).toBe('true'))

    fireEvent.click(thumbBtn)
    await waitFor(() => expect(thumbBtn.getAttribute('aria-pressed')).toBe('false'))
  })

  it('clears the replaced reaction pressed state when a single-reaction channel replaces a prior reaction', async () => {
    ;(apiCall as jest.Mock).mockResolvedValueOnce({
      ok: true,
      result: { id: 'rx-party', messageId: 'msg-1', emoji: '🎉', replaced: 1 },
    })

    render(
      <ReactionBarWidget
        data={{
          id: 'msg-1',
          _reactions: [
            { emoji: '🔥', count: 1, users: [], reactedByMe: true, myReactionId: 'rx-fire' },
            { emoji: '🎉', count: 1, users: [], reactedByMe: false, myReactionId: null },
          ],
        }}
        context={{}}
        onDataChange={() => {}}
      />,
    )

    const partyBtn = screen.getByRole('button', { name: 'Toggle 🎉 reaction' })
    fireEvent.click(partyBtn)

    await waitFor(() => expect(partyBtn.getAttribute('aria-pressed')).toBe('true'))
    expect(screen.queryByRole('button', { name: 'Toggle 🔥 reaction' })).toBeNull()
  })
})
