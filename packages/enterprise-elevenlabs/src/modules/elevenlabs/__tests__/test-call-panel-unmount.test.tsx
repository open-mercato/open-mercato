/**
 * @jest-environment jsdom
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { TestCallPanel } from '../components/TestCallPanel'

const mockPost = jest.fn()
const mockSessionEnd = jest.fn(async () => undefined)
let resolveSession: ((session: unknown) => void) | null = null

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

jest.mock('../components/useElevenLabsMutation', () => ({
  useElevenLabsMutation: () => ({ post: mockPost }),
}))

jest.mock('../components/voiceSession', () => ({
  requestMicrophone: jest.fn(async () => true),
  startVoiceSession: jest.fn(
    () =>
      new Promise((resolve) => {
        resolveSession = resolve
      }),
  ),
}))

beforeEach(() => {
  jest.clearAllMocks()
  resolveSession = null
  mockPost.mockImplementation(async (url: string) => {
    if (url.endsWith('/start')) return { ok: true, status: 200, result: { ok: true, id: 'conv-1', runId: 'run-1' } }
    if (url.endsWith('/accept')) {
      return {
        ok: true,
        status: 200,
        result: { ok: true, conversationToken: 'token', remoteConversationId: 'remote-1', dynamicVariables: {} },
      }
    }
    return { ok: true, status: 200, result: { ok: true } }
  })
})

describe('TestCallPanel', () => {
  it('ends a session that connects after the panel unmounted and reports the call ended', async () => {
    const view = render(<TestCallPanel bindingId="binding-1" />)
    fireEvent.click(screen.getByTestId('elevenlabs-test-call-start'))
    await waitFor(() => expect(resolveSession).not.toBeNull())

    view.unmount()
    await act(async () => {
      resolveSession?.({ mode: 'voice', end: mockSessionEnd, sendText: jest.fn() })
    })

    await waitFor(() => expect(mockSessionEnd).toHaveBeenCalledTimes(1))
    expect(mockPost).toHaveBeenCalledWith('/api/elevenlabs/conversations/conv-1/client-ended', {})
  })

  it('keeps a session that connects while the panel is mounted', async () => {
    render(<TestCallPanel bindingId="binding-1" />)
    fireEvent.click(screen.getByTestId('elevenlabs-test-call-start'))
    await waitFor(() => expect(resolveSession).not.toBeNull())

    await act(async () => {
      resolveSession?.({ mode: 'voice', end: mockSessionEnd, sendText: jest.fn() })
    })

    expect(mockSessionEnd).not.toHaveBeenCalled()
    expect(mockPost).not.toHaveBeenCalledWith('/api/elevenlabs/conversations/conv-1/client-ended', {})
  })
})
