/** @jest-environment jsdom */

import { act, renderHook } from '@testing-library/react'
import { apiCall } from '../../utils/apiCall'
import { APP_EVENT_DOM_NAME, BRIDGE_RECONNECTED_EVENT_ID } from '../../injection/useAppEvent'
import type { MessagePollItem } from '../useMessagesPoll'
import { useMessagesPoll } from '../useMessagesPoll'
import { useMessagesSse } from '../useMessagesSse'

jest.mock('../../utils/apiCall')

const mockApiCall = jest.mocked(apiCall)

function makeMessage(id: string): MessagePollItem {
  return {
    id,
    type: 'direct',
    subject: `Subject ${id}`,
    bodyPreview: `Preview ${id}`,
    senderUserId: 'user-1',
    priority: 'normal',
    status: 'unread',
    hasObjects: false,
    objectCount: 0,
    hasAttachments: false,
    attachmentCount: 0,
    hasActions: false,
  }
}

function mockMessagesResponses(items: unknown, unreadCount: unknown = 0) {
  mockApiCall.mockImplementation(async (url) => {
    if (url === '/api/messages/unread-count') {
      return { ok: true, result: { unreadCount } } as Awaited<ReturnType<typeof apiCall>>
    }
    return { ok: true, result: { items } } as Awaited<ReturnType<typeof apiCall>>
  })
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers()
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe.each([
  ['poll', useMessagesPoll],
  ['SSE', useMessagesSse],
] as const)('useMessages (%s) shared feed behavior', (_transport, useHook) => {
  it('returns only the public result keys and loads inbox messages and unread count with forbidden-redirect header without pulsing on initial load', async () => {
    const initial = [makeMessage('msg-1')]
    mockMessagesResponses(initial, 2)

    const { result } = renderHook(useHook)
    expect(result.current.isLoading).toBe(true)

    await flushMicrotasks()

    expect(Object.keys(result.current).sort()).toEqual([
      'error',
      'hasNew',
      'isLoading',
      'messages',
      'refresh',
      'unreadCount',
    ])
    expect(result.current.isLoading).toBe(false)
    expect(result.current.messages).toEqual(initial)
    expect(result.current.unreadCount).toBe(2)
    expect(result.current.hasNew).toBe(false)
    expect(result.current.error).toBeNull()
    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/messages?folder=inbox&page=1&pageSize=20',
      { headers: { 'x-om-forbidden-redirect': '0' } },
    )
    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/messages/unread-count',
      { headers: { 'x-om-forbidden-redirect': '0' } },
    )
  })

  it('normalizes invalid unread counts and non-array items safely', async () => {
    mockMessagesResponses({ not: 'an array' }, -5)
    const { result } = renderHook(useHook)
    await flushMicrotasks()

    expect(result.current.messages).toEqual([])
    expect(result.current.unreadCount).toBe(0)

    mockMessagesResponses(undefined, 'not-a-number')
    await act(async () => {
      await result.current.refresh()
    })

    expect(result.current.messages).toEqual([])
    expect(result.current.unreadCount).toBe(0)
  })

  it('pulses hasNew on new leading message id, resets timer on rapid updates, and ignores unchanged id', async () => {
    mockMessagesResponses([makeMessage('msg-1')], 1)
    const { result, unmount } = renderHook(useHook)
    await flushMicrotasks()
    expect(result.current.hasNew).toBe(false)

    // Same leading id does not pulse
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.hasNew).toBe(false)

    // New leading id starts 3000ms pulse
    mockMessagesResponses([makeMessage('msg-2'), makeMessage('msg-1')], 2)
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.hasNew).toBe(true)

    // Another new id after 2000ms resets the 3000ms pulse window
    await act(async () => {
      jest.advanceTimersByTime(2000)
    })
    expect(result.current.hasNew).toBe(true)

    mockMessagesResponses([makeMessage('msg-3'), makeMessage('msg-2')], 3)
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.hasNew).toBe(true)

    // 1500ms later (3500ms after msg-2, 1500ms after msg-3) pulse must still be active
    await act(async () => {
      jest.advanceTimersByTime(1500)
    })
    expect(result.current.hasNew).toBe(true)

    // 1500ms later (3000ms after msg-3) pulse clears
    await act(async () => {
      jest.advanceTimersByTime(1500)
    })
    expect(result.current.hasNew).toBe(false)

    // Unmount clears any pending pulse timer
    const clearTimeoutSpy = jest.spyOn(window, 'clearTimeout')
    mockMessagesResponses([makeMessage('msg-4'), makeMessage('msg-3')], 4)
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.hasNew).toBe(true)
    unmount()
    expect(clearTimeoutSpy).toHaveBeenCalled()
  })

  it('uses unified fallback error message and clears error on subsequent success', async () => {
    mockApiCall.mockRejectedValueOnce('raw rejection')
    const { result } = renderHook(useHook)
    await flushMicrotasks()

    expect(result.current.isLoading).toBe(false)
    expect(result.current.error).toBe('Failed to load messages')

    mockApiCall.mockRejectedValueOnce(new Error('Network down'))
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.error).toBe('Network down')

    mockMessagesResponses([makeMessage('msg-1')], 1)
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.error).toBeNull()
    expect(result.current.messages).toHaveLength(1)
  })

  it('ignores stale out-of-order fetches and skips pulse scheduling after unmount', async () => {
    let resolveFirst: (value: Awaited<ReturnType<typeof apiCall>>) => void = () => {}
    let resolveSecond: (value: Awaited<ReturnType<typeof apiCall>>) => void = () => {}
    mockApiCall
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(async () => ({ ok: true, result: { unreadCount: 1 } } as Awaited<ReturnType<typeof apiCall>>))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }))
      .mockImplementationOnce(async () => ({ ok: true, result: { unreadCount: 2 } } as Awaited<ReturnType<typeof apiCall>>))

    const { result } = renderHook(useHook)
    await act(async () => {
      void result.current.refresh()
    })

    // Newer request resolves first
    await act(async () => {
      resolveSecond({ ok: true, result: { items: [makeMessage('msg-2'), makeMessage('msg-1')] } } as Awaited<ReturnType<typeof apiCall>>)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.messages.map((m) => m.id)).toEqual(['msg-2', 'msg-1'])
    expect(result.current.unreadCount).toBe(2)
    expect(result.current.hasNew).toBe(false)

    // Stale first request resolves later and must be discarded
    await act(async () => {
      resolveFirst({ ok: true, result: { items: [makeMessage('msg-1')] } } as Awaited<ReturnType<typeof apiCall>>)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.messages.map((m) => m.id)).toEqual(['msg-2', 'msg-1'])
    expect(result.current.unreadCount).toBe(2)
    expect(result.current.hasNew).toBe(false)

    // Unmount during in-flight refresh (with lastMessageIdRef already seeded) must not schedule a pulse timer
    mockMessagesResponses([makeMessage('msg-seed')], 1)
    const { result: unmountResult, unmount } = renderHook(useHook)
    await flushMicrotasks()
    expect(unmountResult.current.messages.map((m) => m.id)).toEqual(['msg-seed'])

    let resolveLate: (value: Awaited<ReturnType<typeof apiCall>>) => void = () => {}
    mockApiCall
      .mockImplementationOnce(() => new Promise((resolve) => { resolveLate = resolve }))
      .mockImplementationOnce(async () => ({ ok: true, result: { unreadCount: 3 } } as Awaited<ReturnType<typeof apiCall>>))
    const setTimeoutSpy = jest.spyOn(window, 'setTimeout')
    await act(async () => {
      void unmountResult.current.refresh()
    })
    unmount()
    const callsBeforeLate = setTimeoutSpy.mock.calls.length
    await act(async () => {
      resolveLate({ ok: true, result: { items: [makeMessage('msg-3'), makeMessage('msg-seed')] } } as Awaited<ReturnType<typeof apiCall>>)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(unmountResult.current.hasNew).toBe(false)
    expect(setTimeoutSpy.mock.calls.length).toBe(callsBeforeLate)
  })
})

describe('useMessagesPoll transport', () => {
  it('polls every 5000ms, ignores SSE events, and clears interval on unmount', async () => {
    mockMessagesResponses([makeMessage('msg-1')], 1)
    const { unmount } = renderHook(useMessagesPoll)
    await flushMicrotasks()
    expect(mockApiCall).toHaveBeenCalledTimes(2)

    await act(async () => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, { detail: { id: 'messages.message.created' } }))
    })
    expect(mockApiCall).toHaveBeenCalledTimes(2)

    await act(async () => {
      jest.advanceTimersByTime(5000)
    })
    expect(mockApiCall).toHaveBeenCalledTimes(4)

    unmount()
    await act(async () => {
      jest.advanceTimersByTime(10000)
    })
    expect(mockApiCall).toHaveBeenCalledTimes(4)
  })
})

describe('useMessagesSse transport', () => {
  it('refetches on focus, message events, and reconnect without polling, and cleans up on unmount', async () => {
    mockMessagesResponses([makeMessage('msg-1')], 1)
    const { unmount } = renderHook(useMessagesSse)
    await flushMicrotasks()
    expect(mockApiCall).toHaveBeenCalledTimes(2)

    // Does not poll on a 5s timer
    await act(async () => {
      jest.advanceTimersByTime(15000)
    })
    expect(mockApiCall).toHaveBeenCalledTimes(2)

    // Ignores unrelated events
    await act(async () => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, { detail: { id: 'sales.order.created' } }))
    })
    expect(mockApiCall).toHaveBeenCalledTimes(2)

    // Refetches on messages.message.*
    await act(async () => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, { detail: { id: 'messages.message.created' } }))
    })
    await flushMicrotasks()
    expect(mockApiCall).toHaveBeenCalledTimes(4)

    // Refetches on bridge reconnect
    await act(async () => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, { detail: { id: BRIDGE_RECONNECTED_EVENT_ID } }))
    })
    await flushMicrotasks()
    expect(mockApiCall).toHaveBeenCalledTimes(6)

    // Refetches on window focus
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    await flushMicrotasks()
    expect(mockApiCall).toHaveBeenCalledTimes(8)

    // Unmount detaches listeners
    unmount()
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, { detail: { id: 'messages.message.created' } }))
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, { detail: { id: BRIDGE_RECONNECTED_EVENT_ID } }))
    })
    expect(mockApiCall).toHaveBeenCalledTimes(8)
  })
})
