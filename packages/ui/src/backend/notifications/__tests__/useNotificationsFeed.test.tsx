/** @jest-environment jsdom */

import type { ReactNode } from 'react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import {
  emitNotificationNew,
  subscribeNotificationCountChanged,
} from '@open-mercato/shared/lib/frontend/notificationEvents'
import type { NotificationDto } from '@open-mercato/shared/modules/notifications/types'
import { act, renderHook } from '@testing-library/react'
import { apiCall, apiCallOrThrow } from '../../utils/apiCall'
import { APP_EVENT_DOM_NAME, BRIDGE_RECONNECTED_EVENT_ID } from '../../injection/useAppEvent'
import { dispatchNotificationHandlers, getRequiredNotificationHandlerFeatures } from '../NotificationDispatcher'
import { useNotificationsPoll } from '../useNotificationsPoll'
import { useNotificationsSse } from '../useNotificationsSse'

jest.mock('../../utils/apiCall')
jest.mock('../NotificationDispatcher')

const mockApiCall = jest.mocked(apiCall)
const mockDispatch = jest.mocked(dispatchNotificationHandlers)
const mockGetRequiredFeatures = jest.mocked(getRequiredNotificationHandlerFeatures)

function wrapper({ children }: { children: ReactNode }) {
  return <I18nProvider locale="en" dict={{}}>{children}</I18nProvider>
}

function makeNotification(id: string, status: 'unread' | 'read' = 'unread'): NotificationDto {
  return {
    id,
    type: 'example.test',
    title: `Notification ${id}`,
    severity: 'info',
    status,
    createdAt: '2026-12-19T10:00:00.000Z',
  } as NotificationDto
}

let listItems: NotificationDto[] = []
let unreadCountValue = 0

function installDefaultApiMock() {
  mockApiCall.mockImplementation(async (url, init) => {
    if (url === '/api/auth/feature-check') {
      return { ok: true, result: { granted: ['example.notifications'] } } as Awaited<ReturnType<typeof apiCall>>
    }
    if (url === '/api/notifications/unread-count') {
      return { ok: true, result: { unreadCount: unreadCountValue } } as Awaited<ReturnType<typeof apiCall>>
    }
    if (url.startsWith('/api/notifications/') && url.endsWith('/read') && init?.method === 'PUT') {
      return { ok: true, result: {} } as Awaited<ReturnType<typeof apiCall>>
    }
    return { ok: true, result: { items: listItems } } as Awaited<ReturnType<typeof apiCall>>
  })
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

type MockApiResult = Awaited<ReturnType<typeof apiCall>>

function deferApiResult() {
  let resolve!: (value: MockApiResult) => void
  const promise = new Promise<MockApiResult>((complete) => { resolve = complete })
  return { promise, resolve }
}

function deferRefresh() {
  const list = deferApiResult()
  const count = deferApiResult()
  const confirmedCount = deferApiResult()
  const requestCount = jest.fn(() => confirmedCount.promise).mockReturnValueOnce(count.promise)
  mockApiCall.mockImplementation((url) =>
    url === '/api/notifications/unread-count' ? requestCount() : list.promise,
  )
  return { list, count, confirmedCount, requestCount }
}

function deliverNotification(notification: NotificationDto) {
  act(() => {
    window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
      detail: { id: 'notifications.notification.created', payload: { notification } },
    }))
  })
}

const PUBLIC_KEYS = [
  'dismiss',
  'dismissUndo',
  'error',
  'executeAction',
  'hasNew',
  'isLoading',
  'markAllRead',
  'markAsRead',
  'notifications',
  'refresh',
  'undoDismiss',
  'unreadCount',
]

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers()
  listItems = []
  unreadCountValue = 0
  mockGetRequiredFeatures.mockReturnValue([])
  installDefaultApiMock()
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe.each([
  ['poll', useNotificationsPoll],
  ['SSE', useNotificationsSse],
] as const)('useNotifications (%s) shared feed behavior', (_transport, useHook) => {
  it('returns only the public result keys and loads without pulsing on initial mount', async () => {
    listItems = [makeNotification('n-1')]
    unreadCountValue = 1
    const { result } = renderHook(useHook, { wrapper })
    await flushMicrotasks()

    expect(Object.keys(result.current).sort()).toEqual(PUBLIC_KEYS)
    expect(result.current.isLoading).toBe(false)
    expect(result.current.notifications).toEqual(listItems)
    expect(result.current.unreadCount).toBe(1)
    expect(result.current.hasNew).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it('deduplicates unread count emissions across fetches and local markAsRead mutations', async () => {
    const counts: number[] = []
    const unsub = subscribeNotificationCountChanged((count) => counts.push(count))
    try {
      listItems = [makeNotification('n-1', 'unread'), makeNotification('n-2', 'unread')]
      unreadCountValue = 2
      const { result } = renderHook(useHook, { wrapper })
      await flushMicrotasks()
      expect(counts).toEqual([2])

      // Repeated fetch with unchanged count must not emit again
      await act(async () => {
        result.current.refresh()
      })
      await flushMicrotasks()
      expect(counts).toEqual([2])

      // Local markAsRead updates unreadCount and emits immediately for both transports
      await act(async () => {
        await result.current.markAsRead('n-1')
      })
      await flushMicrotasks()
      expect(result.current.unreadCount).toBe(1)
      expect(counts).toEqual([2, 1])

      // Subsequent fetch agreeing with 1 must not emit a duplicate
      unreadCountValue = 1
      await act(async () => {
        result.current.refresh()
      })
      await flushMicrotasks()
      expect(counts).toEqual([2, 1])
    } finally {
      unsub()
    }
  })

  it('pulses hasNew on new leading notification id, resets timer on rapid updates, and clears on unmount', async () => {
    listItems = [makeNotification('n-1')]
    unreadCountValue = 1
    const { result, unmount } = renderHook(useHook, { wrapper })
    await flushMicrotasks()
    expect(result.current.hasNew).toBe(false)

    listItems = [makeNotification('n-2'), makeNotification('n-1')]
    unreadCountValue = 2
    await act(async () => {
      result.current.refresh()
    })
    await flushMicrotasks()
    expect(result.current.hasNew).toBe(true)

    await act(async () => {
      jest.advanceTimersByTime(2000)
    })
    expect(result.current.hasNew).toBe(true)

    listItems = [makeNotification('n-3'), makeNotification('n-2')]
    unreadCountValue = 3
    await act(async () => {
      result.current.refresh()
    })
    await flushMicrotasks()
    expect(result.current.hasNew).toBe(true)

    await act(async () => {
      jest.advanceTimersByTime(1500)
    })
    expect(result.current.hasNew).toBe(true)

    await act(async () => {
      jest.advanceTimersByTime(1500)
    })
    expect(result.current.hasNew).toBe(false)

    const clearTimeoutSpy = jest.spyOn(window, 'clearTimeout')
    listItems = [makeNotification('n-4'), makeNotification('n-3')]
    unreadCountValue = 4
    await act(async () => {
      result.current.refresh()
    })
    await flushMicrotasks()
    expect(result.current.hasNew).toBe(true)
    unmount()
    expect(clearTimeoutSpy).toHaveBeenCalled()
  })

  it('refetches on om:notifications:new DOM event', async () => {
    listItems = [makeNotification('n-1')]
    unreadCountValue = 1
    renderHook(useHook, { wrapper })
    await flushMicrotasks()
    const callsAfterMount = mockApiCall.mock.calls.length

    act(() => {
      emitNotificationNew({ id: 'n-2', type: 'example.test', title: 'New', severity: 'info' })
    })
    await flushMicrotasks()
    expect(mockApiCall.mock.calls.length).toBeGreaterThan(callsAfterMount)
  })

  it('replays handlers when required feature grants resolve after initial fetch', async () => {
    mockGetRequiredFeatures.mockReturnValue(['example.notifications'])
    let resolveFeatures: (value: { ok: true; result: { granted: string[] } }) => void = () => {
      throw new Error('Expected pending feature check')
    }
    mockApiCall.mockImplementation(async (url) => {
      if (url === '/api/auth/feature-check') {
        return new Promise((resolve) => {
          resolveFeatures = resolve
        }) as ReturnType<typeof apiCall>
      }
      if (url === '/api/notifications/unread-count') {
        return { ok: true, result: { unreadCount: 1 } } as Awaited<ReturnType<typeof apiCall>>
      }
      return { ok: true, result: { items: [makeNotification('n-1')] } } as Awaited<ReturnType<typeof apiCall>>
    })

    renderHook(useHook, { wrapper })
    await flushMicrotasks()

    expect(mockDispatch).toHaveBeenLastCalledWith(
      [expect.objectContaining({ id: 'n-1' })],
      expect.objectContaining({ features: [], featuresPending: true }),
    )

    await act(async () => {
      resolveFeatures({ ok: true, result: { granted: ['example.notifications'] } })
      await Promise.resolve()
    })

    expect(mockDispatch).toHaveBeenLastCalledWith(
      [expect.objectContaining({ id: 'n-1' })],
      expect.objectContaining({ features: ['example.notifications'], featuresPending: false }),
    )
  })

  it('captures fetch errors and clears error after recovery', async () => {
    mockApiCall.mockRejectedValueOnce('raw rejection')
    const { result } = renderHook(useHook, { wrapper })
    await flushMicrotasks()

    expect(result.current.isLoading).toBe(false)
    expect(result.current.error).toBe('Failed to fetch notifications')

    mockApiCall.mockRejectedValueOnce(new Error('Server unreachable'))
    await act(async () => {
      result.current.refresh()
    })
    await flushMicrotasks()
    expect(result.current.error).toBe('Server unreachable')

    installDefaultApiMock()
    listItems = [makeNotification('n-1')]
    await act(async () => {
      result.current.refresh()
    })
    await flushMicrotasks()
    expect(result.current.error).toBeNull()
  })

  it('does not falsely pulse when dismissing the leading notification reveals an already-seen item', async () => {
    listItems = [makeNotification('n-2'), makeNotification('n-1')]
    unreadCountValue = 2
    const { result } = renderHook(useHook, { wrapper })
    await flushMicrotasks()
    expect(result.current.hasNew).toBe(false)

    // Dismiss leading item n-2; next fetch returns already-seen n-1
    listItems = [makeNotification('n-1')]
    unreadCountValue = 1
    await act(async () => {
      result.current.refresh()
    })
    await flushMicrotasks()
    expect(result.current.notifications.map((n) => n.id)).toEqual(['n-1'])
    expect(result.current.hasNew).toBe(false)

    // Genuinely unseen item n-3 pulses
    listItems = [makeNotification('n-3'), makeNotification('n-1')]
    unreadCountValue = 2
    await act(async () => {
      result.current.refresh()
    })
    await flushMicrotasks()
    expect(result.current.hasNew).toBe(true)
  })

  it('normalizes non-array items and invalid unread counts and ignores responses after unmount', async () => {
    mockApiCall.mockImplementation(async (url) => {
      if (url === '/api/notifications/unread-count') {
        return { ok: true, result: { unreadCount: -7 } } as Awaited<ReturnType<typeof apiCall>>
      }
      return { ok: true, result: { items: { bad: true } } } as Awaited<ReturnType<typeof apiCall>>
    })
    const { result } = renderHook(useHook, { wrapper })
    await flushMicrotasks()
    expect(result.current.notifications).toEqual([])
    expect(result.current.unreadCount).toBe(0)

    // Seed an item, then unmount while a fetch with a new item is in flight
    installDefaultApiMock()
    listItems = [makeNotification('n-1')]
    unreadCountValue = 1
    await act(async () => {
      result.current.refresh()
    })
    await flushMicrotasks()

    // Seed lastIdRef on a fresh hook, then unmount while a refresh with a new item is in flight
    const { result: unmountResult, unmount } = renderHook(useHook, { wrapper })
    await flushMicrotasks()
    expect(unmountResult.current.notifications.map((n) => n.id)).toEqual(['n-1'])

    let resolveLate: (value: Awaited<ReturnType<typeof apiCall>>) => void = () => {}
    mockApiCall.mockImplementation(async (url) => {
      if (url === '/api/notifications/unread-count') {
        return { ok: true, result: { unreadCount: 2 } } as Awaited<ReturnType<typeof apiCall>>
      }
      return new Promise((resolve) => { resolveLate = resolve }) as ReturnType<typeof apiCall>
    })
    const setTimeoutSpy = jest.spyOn(window, 'setTimeout')
    const dispatchBefore = mockDispatch.mock.calls.length
    await act(async () => {
      unmountResult.current.refresh()
    })
    unmount()
    const timersBefore = setTimeoutSpy.mock.calls.length
    await act(async () => {
      resolveLate({ ok: true, result: { items: [makeNotification('n-late'), makeNotification('n-1')] } } as Awaited<ReturnType<typeof apiCall>>)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(setTimeoutSpy.mock.calls.length).toBe(timersBefore)
    expect(mockDispatch.mock.calls.length).toBe(dispatchBefore)
  })
})

describe('useNotificationsPoll transport', () => {
  it('polls every 5000ms, wires refreshNotificationsOnDispatch, and clears interval on unmount', async () => {
    listItems = [makeNotification('n-1')]
    unreadCountValue = 1
    const { unmount } = renderHook(useNotificationsPoll, { wrapper })
    await flushMicrotasks()
    expect(mockApiCall).toHaveBeenCalledTimes(2)

    const context = mockDispatch.mock.calls[0]?.[1]
    expect(context).toBeDefined()
    act(() => {
      context.refreshNotifications()
    })
    await flushMicrotasks()
    expect(mockApiCall).toHaveBeenCalledTimes(4)

    await act(async () => {
      jest.advanceTimersByTime(5000)
    })
    await flushMicrotasks()
    expect(mockApiCall).toHaveBeenCalledTimes(6)

    unmount()
    await act(async () => {
      jest.advanceTimersByTime(10000)
    })
    expect(mockApiCall).toHaveBeenCalledTimes(6)
  })
})

describe('useNotificationsSse transport', () => {
  it.each(['event', 'response'])('keeps an acknowledged read when an unread echo arrives with the %s first', async (first) => {
    const newest = makeNotification('newest')
    const original = makeNotification('older')
    listItems = [newest, original]
    unreadCountValue = 2
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    const read = { ...original, status: 'read' as const, readAt: '2026-12-19T10:01:00.000Z' }
    const response = deferApiResult()
    jest.mocked(apiCallOrThrow).mockReturnValueOnce(response.promise)
    const request = result.current.markAsRead(original.id)
    await flushMicrotasks()
    await act(async () => {
      if (first === 'event') deliverNotification(read)
      response.resolve({ ok: true, result: { ok: true } } as MockApiResult)
      await request
      if (first === 'response') deliverNotification(read)
    })
    const dispatchCount = mockDispatch.mock.calls.length

    deliverNotification(original)
    deliverNotification({ ...original, createdAt: '2026-12-19T09:59:00.000Z' })

    expect(result.current.notifications).toEqual([newest, read])
    expect(result.current.unreadCount).toBe(1)
    expect(result.current.hasNew).toBe(false)
    expect(mockDispatch).toHaveBeenCalledTimes(dispatchCount)
  })

  it('accepts a newer unread group once and ignores unread replays of its earlier generation', async () => {
    const original = makeNotification('group')
    listItems = [original]
    unreadCountValue = 1
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    const read = { ...original, status: 'read' as const, readAt: '2026-12-19T10:01:00.000Z' }
    deliverNotification(read)
    expect(result.current.unreadCount).toBe(0)
    const updated = { ...original, title: 'Updated group', createdAt: '2026-12-19T10:02:00.000Z' }

    deliverNotification(updated)
    const dispatchCount = mockDispatch.mock.calls.length
    deliverNotification(updated)
    deliverNotification(original)

    expect(result.current.notifications).toEqual([updated])
    expect(result.current.unreadCount).toBe(1)
    expect(mockDispatch).toHaveBeenCalledTimes(dispatchCount)
  })

  it.each(['event', 'response'])('applies a single read once in both tabs with the %s first', async (first) => {
    listItems = [makeNotification('newest'), makeNotification('older')]
    unreadCountValue = 2
    const firstTab = renderHook(useNotificationsSse, { wrapper })
    const secondTab = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    const read = { ...makeNotification('older', 'read'), readAt: '2026-12-19T10:01:00.000Z' }
    const response = deferApiResult()
    jest.mocked(apiCallOrThrow).mockReturnValueOnce(response.promise)
    const request = firstTab.result.current.markAsRead('older')
    await flushMicrotasks()
    expect(apiCallOrThrow).toHaveBeenCalledWith('/api/notifications/older/read', { method: 'PUT' })
    await act(async () => {
      if (first === 'event') deliverNotification(read)
      response.resolve({ ok: true, result: { ok: true } } as MockApiResult)
      await request
      if (first === 'response') deliverNotification(read)
    })
    deliverNotification(read)
    for (const tab of [firstTab, secondTab]) {
      expect(tab.result.current.notifications).toEqual([listItems[0], read])
      expect(tab.result.current.unreadCount).toBe(1)
      expect(tab.result.current.hasNew).toBe(false)
      tab.unmount()
    }
  })

  it('retains the local read through an older list response before the read event arrives', async () => {
    listItems = [makeNotification('newest'), makeNotification('older')]
    unreadCountValue = 2
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    const refresh = deferRefresh()
    act(() => { result.current.refresh() })
    await act(async () => { await result.current.markAsRead('older') })
    await act(async () => {
      refresh.list.resolve({ ok: true, result: { items: listItems } } as MockApiResult)
      refresh.count.resolve({ ok: true, result: { unreadCount: 2 } } as MockApiResult)
      refresh.confirmedCount.resolve({ ok: true, result: { unreadCount: 1 } } as MockApiResult)
    })
    expect(result.current.unreadCount).toBe(1)
    const beforeEcho = result.current.notifications[1].status
    const read = { ...makeNotification('older', 'read'), readAt: '2026-12-19T10:01:00.000Z' }
    deliverNotification(read)
    expect(result.current.unreadCount).toBe(1)
    expect(beforeEcho).toBe('read')
    expect(result.current.notifications).toEqual([listItems[0], read])
  })

  it('accepts a fresh unread result for an item that arrived while marking all as read', async () => {
    const original = makeNotification('existing')
    const arrived = makeNotification('arrival')
    listItems = [original]
    unreadCountValue = 1
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    const response = deferApiResult()
    jest.mocked(apiCallOrThrow).mockReturnValueOnce(response.promise)
    const request = result.current.markAllRead()
    await flushMicrotasks()
    deliverNotification(arrived)
    await act(async () => {
      response.resolve({ ok: true, result: { ok: true } } as MockApiResult)
      await request
    })
    expect(result.current.notifications[0]).toEqual(arrived)
    expect(result.current.notifications[1].status).toBe('read')
    expect(result.current.unreadCount).toBe(1)
    listItems = [arrived, makeNotification('existing', 'read')]
    act(() => { result.current.refresh() })
    await flushMicrotasks()
    expect(result.current.notifications).toEqual(listItems)
    expect(result.current.unreadCount).toBe(1)
  })

  it('reconciles the global count when a burst during bulk read fills the visible page', async () => {
    listItems = [makeNotification('existing')]
    unreadCountValue = 1
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    const response = deferApiResult()
    jest.mocked(apiCallOrThrow).mockReturnValueOnce(response.promise)
    const request = result.current.markAllRead()
    await flushMicrotasks()
    const arrivals = Array.from({ length: 51 }, (_, index) => makeNotification(`arrival-${index}`))
    for (const notification of arrivals) deliverNotification(notification)
    listItems = arrivals.slice().reverse().slice(0, 50)
    unreadCountValue = arrivals.length
    await act(async () => {
      response.resolve({ ok: true, result: { ok: true } } as MockApiResult)
      await request
    })
    expect(result.current.notifications).toEqual(listItems)
    expect(result.current.unreadCount).toBe(51)
  })

  it('restores a notification after a fresh list reports the provisional action was rolled back', async () => {
    const original = makeNotification('action', 'read')
    listItems = [{ ...original, status: 'actioned', actionTaken: 'accepted' }]
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    expect(result.current.notifications[0].status).toBe('actioned')
    listItems = [original]
    act(() => { result.current.refresh() })
    await flushMicrotasks()
    expect(result.current.notifications).toEqual([original])
    expect(result.current.unreadCount).toBe(0)
  })

  it('does not undo a completed action when its read arrives late', async () => {
    const original = makeNotification('action')
    const actioned = { ...original, status: 'actioned' as const, actionTaken: 'accepted' }
    listItems = [actioned]
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    deliverNotification({ ...original, status: 'read', readAt: '2026-12-19T10:01:00.000Z' })
    expect(result.current.notifications).toEqual([actioned])
    expect(result.current.unreadCount).toBe(0)
  })

  it('accepts a refreshed group from the list when its earlier read arrived during the request', async () => {
    const original = makeNotification('group')
    listItems = [original]
    unreadCountValue = 1
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    const refresh = deferRefresh()
    act(() => { result.current.refresh() })
    deliverNotification({ ...original, status: 'read', readAt: '2026-12-19T10:01:00.000Z' })
    const updated = { ...original, title: 'Updated group', createdAt: '2026-12-19T10:02:00.000Z' }
    await act(async () => {
      refresh.list.resolve({ ok: true, result: { items: [updated] } } as MockApiResult)
      refresh.count.resolve({ ok: true, result: { unreadCount: 1 } } as MockApiResult)
      refresh.confirmedCount.resolve({ ok: true, result: { unreadCount: 1 } } as MockApiResult)
    })
    expect(result.current.notifications).toEqual([updated])
    expect(result.current.unreadCount).toBe(1)
  })

  it('preserves order and count when the read response and its echo overtake a stale refresh', async () => {
    listItems = [makeNotification('newest'), makeNotification('older')]
    unreadCountValue = 2
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    const refresh = deferRefresh()
    act(() => { result.current.refresh() })
    await act(async () => { await result.current.markAsRead('older') })
    const read = { ...makeNotification('older', 'read'), readAt: '2026-12-19T10:01:00.000Z' }
    deliverNotification(read)
    await act(async () => {
      refresh.list.resolve({ ok: true, result: { items: listItems } } as MockApiResult)
      refresh.count.resolve({ ok: true, result: { unreadCount: 2 } } as MockApiResult)
      refresh.confirmedCount.resolve({ ok: true, result: { unreadCount: 1 } } as MockApiResult)
    })
    expect(result.current.notifications).toEqual([listItems[0], read])
    expect(result.current.unreadCount).toBe(1)
  })

  it('keeps a refreshed group unread when the earlier read arrives late', async () => {
    const original = makeNotification('group')
    listItems = [original]
    unreadCountValue = 1
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    const response = deferApiResult()
    jest.mocked(apiCallOrThrow).mockReturnValueOnce(response.promise)
    const request = result.current.markAsRead(original.id)
    await flushMicrotasks()
    const updated = { ...original, title: 'Updated', createdAt: '2026-12-19T10:02:00.000Z' }
    deliverNotification(updated)
    deliverNotification({ ...original, status: 'read', readAt: '2026-12-19T10:01:00.000Z' })
    await act(async () => {
      response.resolve({ ok: true, result: { ok: true } } as MockApiResult)
      await request
    })
    expect(result.current.notifications).toEqual([updated])
    expect(result.current.unreadCount).toBe(1)
  })

  it('reconciles an off-page bulk read without displacing recent items or pulsing the bell', async () => {
    const unread = Array.from({ length: 75 }, (_, index) => makeNotification(`item-${index}`))
    listItems = unread.slice(0, 50)
    unreadCountValue = unread.length
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    const updates = unread.map((item) => ({ ...item, status: 'read' as const, readAt: '2026-12-19T10:02:00.000Z' }))
    listItems = updates.slice(0, 50)
    unreadCountValue = 0
    act(() => {
      for (const notification of updates.reverse()) deliverNotification(notification)
    })
    await flushMicrotasks()
    expect(result.current.hasNew).toBe(false)
    expect(result.current.notifications).toEqual(listItems)
    expect(result.current.unreadCount).toBe(0)
    expect(mockApiCall.mock.calls.filter(([url]) => url === '/api/notifications?pageSize=50')).toHaveLength(2)
    await act(async () => { jest.advanceTimersByTime(1000) })
    expect(mockApiCall.mock.calls.filter(([url]) => url === '/api/notifications?pageSize=50')).toHaveLength(3)
    expect(result.current.unreadCount).toBe(0)
  })

  it('updates the latest group and applies a remote read once without a new-item pulse', async () => {
    listItems = [makeNotification('group', 'read')]
    unreadCountValue = 0
    const { result, unmount } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    function emit(notification: NotificationDto) {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: { id: 'notifications.notification.created', payload: { notification } },
      }))
    }
    const refreshed = { ...makeNotification('group', 'unread'), title: 'Updated', createdAt: '2026-12-19T10:02:00.000Z' }
    act(() => { emit(refreshed); emit(refreshed) })
    expect(result.current.notifications).toEqual([refreshed])
    expect(result.current.unreadCount).toBe(1)
    expect(result.current.hasNew).toBe(false)
    act(() => { emit({ ...refreshed, status: 'read' }) })
    expect(result.current.notifications[0].status).toBe('read')
    expect(result.current.unreadCount).toBe(0)
    unmount()
  })

  it('keeps optimistic insert, deduplicates, pulses, avoids refetch loops, and falls back when payload lacks id', async () => {
    const counts: number[] = []
    const unsub = subscribeNotificationCountChanged((count) => counts.push(count))
    try {
      listItems = [makeNotification('n-1', 'unread')]
      unreadCountValue = 1
      const { result, unmount } = renderHook(useNotificationsSse, { wrapper })
      await flushMicrotasks()
      expect(counts).toEqual([1])

      // Does not poll on a 5s timer
      await act(async () => {
        jest.advanceTimersByTime(15000)
      })
      expect(mockApiCall).toHaveBeenCalledTimes(2)

      // refreshNotifications is a no-op on SSE
      const dispatchContext = mockDispatch.mock.calls[0]?.[1]
      expect(dispatchContext).toBeDefined()
      act(() => {
        dispatchContext.refreshNotifications()
      })
      await flushMicrotasks()
      expect(mockApiCall).toHaveBeenCalledTimes(2)

      // Optimistic unread insert updates list, unreadCount, pulse, and dispatches
      const liveUnread = makeNotification('n-2', 'unread')
      act(() => {
        window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
          detail: { id: 'notifications.notification.created', payload: { notification: liveUnread } },
        }))
      })
      await flushMicrotasks()
      expect(result.current.notifications.map((n) => n.id)).toEqual(['n-2', 'n-1'])
      expect(result.current.unreadCount).toBe(2)
      expect(result.current.hasNew).toBe(true)
      expect(counts).toEqual([1, 2])
      expect(mockDispatch).toHaveBeenLastCalledWith([liveUnread], expect.any(Object))

      // Duplicate lastIdRef is ignored
      const dispatchCountAfterLive = mockDispatch.mock.calls.length
      act(() => {
        window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
          detail: { id: 'notifications.notification.created', payload: { notification: liveUnread } },
        }))
      })
      await flushMicrotasks()
      expect(result.current.unreadCount).toBe(2)
      expect(mockDispatch.mock.calls.length).toBe(dispatchCountAfterLive)

      // Read notification does not increment unreadCount
      const liveRead = makeNotification('n-3', 'read')
      act(() => {
        window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
          detail: { id: 'notifications.notification.created', payload: { notification: liveRead } },
        }))
      })
      await flushMicrotasks()
      expect(result.current.notifications.map((n) => n.id)).toEqual(['n-3', 'n-2', 'n-1'])
      expect(result.current.unreadCount).toBe(2)

      // Missing notification id falls back to fetchNotifications
      const callsBeforeFallback = mockApiCall.mock.calls.length
      act(() => {
        window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
          detail: { id: 'notifications.notification.created', payload: {} },
        }))
      })
      await flushMicrotasks()
      expect(mockApiCall.mock.calls.length).toBe(callsBeforeFallback + 2)

      // Reconnect/batch_created/focus refetch with a new leading id now also pulses hasNew
      await act(async () => {
        jest.advanceTimersByTime(3000)
      })
      expect(result.current.hasNew).toBe(false)

      listItems = [makeNotification('n-4', 'unread'), makeNotification('n-3', 'read')]
      unreadCountValue = 3
      act(() => {
        window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
          detail: { id: 'notifications.notification.batch_created', payload: { count: 1 } },
        }))
      })
      await flushMicrotasks()
      expect(result.current.hasNew).toBe(true)
      expect(result.current.unreadCount).toBe(3)

      const callsBeforeReconnect = mockApiCall.mock.calls.length
      act(() => {
        window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
          detail: { id: BRIDGE_RECONNECTED_EVENT_ID },
        }))
      })
      await flushMicrotasks()
      expect(mockApiCall.mock.calls.length).toBe(callsBeforeReconnect + 2)

      const callsBeforeFocus = mockApiCall.mock.calls.length
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      await flushMicrotasks()
      expect(mockApiCall.mock.calls.length).toBe(callsBeforeFocus + 2)

      unmount()
      const callsAfterUnmount = mockApiCall.mock.calls.length
      act(() => {
        window.dispatchEvent(new Event('focus'))
        window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
          detail: { id: 'notifications.notification.batch_created', payload: { count: 1 } },
        }))
        window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
          detail: { id: BRIDGE_RECONNECTED_EVENT_ID },
        }))
      })
      expect(mockApiCall.mock.calls.length).toBe(callsAfterUnmount)
    } finally {
      unsub()
    }
  })

  it('caps optimistic inserts at 50 items and deduplicates an existing item without growing the list', async () => {
    listItems = Array.from({ length: 50 }, (_, index) => makeNotification(`n-${50 - index}`, 'read'))
    unreadCountValue = 0
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    expect(result.current.notifications).toHaveLength(50)

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: {
          id: 'notifications.notification.created',
          payload: { notification: makeNotification('n-51', 'unread') },
        },
      }))
    })
    await flushMicrotasks()
    expect(result.current.notifications).toHaveLength(50)
    expect(result.current.notifications[0]?.id).toBe('n-51')
    expect(result.current.notifications.some((n) => n.id === 'n-1')).toBe(false)

    // Re-inserting an existing older item moves it to the top without duplicating
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: {
          id: 'notifications.notification.created',
          payload: { notification: makeNotification('n-40', 'read') },
        },
      }))
    })
    await flushMicrotasks()
    expect(result.current.notifications).toHaveLength(50)
    expect(result.current.notifications[0]?.id).toBe('n-40')
    expect(result.current.notifications.filter((n) => n.id === 'n-40')).toHaveLength(1)
  })

  it('does not double-increment unreadCount or re-pulse when an existing older unread item is re-delivered via SSE', async () => {
    listItems = [makeNotification('n-2', 'unread'), makeNotification('n-1', 'unread')]
    unreadCountValue = 2
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()
    expect(result.current.unreadCount).toBe(2)
    expect(result.current.hasNew).toBe(false)

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: {
          id: 'notifications.notification.created',
          payload: { notification: makeNotification('n-1', 'unread') },
        },
      }))
    })
    await flushMicrotasks()
    expect(result.current.notifications.map((n) => n.id)).toEqual(['n-1', 'n-2'])
    expect(result.current.unreadCount).toBe(2)
    expect(result.current.hasNew).toBe(false)
  })

  it.each([
    { listSnapshot: 'stale', countSnapshot: 'fresh', firstResponse: 'list' },
    { listSnapshot: 'failed', countSnapshot: 'fresh', firstResponse: 'list' },
    { listSnapshot: 'stale', countSnapshot: 'fresh', firstResponse: 'count' },
    { listSnapshot: 'failed', countSnapshot: 'fresh', firstResponse: 'count' },
    { listSnapshot: 'stale', countSnapshot: 'stale', firstResponse: 'count' },
    { listSnapshot: 'failed', countSnapshot: 'stale', firstResponse: 'count' },
    { listSnapshot: 'fresh', countSnapshot: 'stale', firstResponse: 'count' },
  ])('reconciles an overlapping SSE insert with a $listSnapshot list and $countSnapshot count ($firstResponse first)', async ({
    listSnapshot,
    countSnapshot,
    firstResponse,
  }) => {
    const counts: number[] = []
    const unsub = subscribeNotificationCountChanged((count) => counts.push(count))
    try {
      const original = makeNotification('n-1')
      const live = makeNotification('n-2')
      listItems = [original]
      unreadCountValue = 1
      const { result } = renderHook(useNotificationsSse, { wrapper })
      await flushMicrotasks()
      expect(counts).toEqual([1])

      const { list, count, confirmedCount, requestCount } = deferRefresh()
      act(() => { result.current.refresh() })
      const listResponse = listSnapshot === 'failed'
        ? { ok: false, status: 503, result: null }
        : { ok: true, result: { items: listSnapshot === 'fresh' ? [live, original] : [original] } }
      const countResponse = { ok: true, result: { unreadCount: countSnapshot === 'fresh' ? 2 : 1 } }

      if (firstResponse === 'list') {
        await act(async () => { list.resolve(listResponse as MockApiResult) })
      } else {
        await act(async () => { count.resolve(countResponse as MockApiResult) })
      }

      deliverNotification(live)
      expect(result.current.notifications.map((n) => n.id)).toEqual(['n-2', 'n-1'])
      expect(result.current.unreadCount).toBe(2)
      expect(counts).toEqual([1, 2])

      await act(async () => {
        if (firstResponse === 'list') {
          count.resolve(countResponse as MockApiResult)
        } else {
          list.resolve(listResponse as MockApiResult)
        }
      })
      expect(result.current.notifications.map((n) => n.id)).toEqual(['n-2', 'n-1'])
      expect(result.current.unreadCount).toBe(2)
      expect(mockApiCall.mock.calls.filter(([url]) => url === '/api/notifications?pageSize=50')).toHaveLength(2)
      expect(requestCount).toHaveBeenCalledTimes(2)

      await act(async () => { confirmedCount.resolve({ ok: true, result: { unreadCount: 2 } } as MockApiResult) })
      expect(counts).toEqual([1, 2])

      installDefaultApiMock()
      listItems = [{ ...live, status: 'read' }, original]
      unreadCountValue = 1
      await act(async () => { result.current.refresh() })
      expect(result.current.notifications).toEqual(listItems)
      expect(result.current.unreadCount).toBe(1)
      expect(counts).toEqual([1, 2, 1])
    } finally {
      unsub()
    }
  })

  it('confirms the count again when another unread SSE notification arrives during confirmation', async () => {
    const original = makeNotification('n-1')
    listItems = [original]
    unreadCountValue = 1
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()

    const { list, count, confirmedCount, requestCount } = deferRefresh()
    act(() => { result.current.refresh() })
    deliverNotification(makeNotification('n-2'))
    await act(async () => {
      list.resolve({ ok: true, result: { items: [original] } } as MockApiResult)
      count.resolve({ ok: true, result: { unreadCount: 1 } } as MockApiResult)
    })
    expect(requestCount).toHaveBeenCalledTimes(2)

    const nextConfirmation = deferApiResult()
    requestCount.mockReturnValueOnce(nextConfirmation.promise)
    deliverNotification(makeNotification('n-3'))
    await act(async () => {
      confirmedCount.resolve({ ok: true, result: { unreadCount: 2 } } as MockApiResult)
    })
    expect(result.current.unreadCount).toBe(3)
    expect(requestCount).toHaveBeenCalledTimes(3)

    deliverNotification(makeNotification('n-4', 'read'))
    await act(async () => {
      nextConfirmation.resolve({ ok: true, result: { unreadCount: 4 } } as MockApiResult)
    })
    expect(result.current.notifications.map((n) => n.id)).toEqual(['n-4', 'n-3', 'n-2', 'n-1'])
    expect(result.current.unreadCount).toBe(4)
    expect(requestCount).toHaveBeenCalledTimes(3)
  })

  it.each(['a subsequent refresh', 'unmount'])('ignores a pending count confirmation after %s', async (supersedingAction) => {
    const original = makeNotification('n-1')
    const live = makeNotification('n-2')
    listItems = [original]
    unreadCountValue = 1
    const { result, unmount } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()

    const { list, count, confirmedCount, requestCount } = deferRefresh()
    act(() => { result.current.refresh() })
    deliverNotification(live)
    await act(async () => {
      list.resolve({ ok: true, result: { items: [original] } } as MockApiResult)
      count.resolve({ ok: true, result: { unreadCount: 1 } } as MockApiResult)
    })
    expect(requestCount).toHaveBeenCalledTimes(2)

    deliverNotification(makeNotification('n-3'))
    if (supersedingAction === 'unmount') {
      unmount()
    } else {
      installDefaultApiMock()
      listItems = [{ ...live, status: 'read' }]
      unreadCountValue = 0
      await act(async () => { result.current.refresh() })
      expect(result.current.unreadCount).toBe(0)
    }

    const apiCalls = mockApiCall.mock.calls.length
    await act(async () => {
      confirmedCount.resolve({ ok: true, result: { unreadCount: 2 } } as MockApiResult)
    })
    expect(mockApiCall).toHaveBeenCalledTimes(apiCalls)
    if (supersedingAction !== 'unmount') {
      expect(result.current.notifications).toEqual(listItems)
      expect(result.current.unreadCount).toBe(0)
    }
  })

  it('keeps the optimistic count if confirmation fails and accepts the next successful refresh', async () => {
    const original = makeNotification('n-1')
    const live = makeNotification('n-2')
    listItems = [original]
    unreadCountValue = 1
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()

    const { list, count, confirmedCount, requestCount } = deferRefresh()
    act(() => { result.current.refresh() })
    deliverNotification(live)
    await act(async () => {
      list.resolve({ ok: true, result: { items: [original] } } as MockApiResult)
      count.resolve({ ok: true, result: { unreadCount: 4 } } as MockApiResult)
    })
    expect(requestCount).toHaveBeenCalledTimes(2)

    await act(async () => {
      confirmedCount.resolve({ ok: false, status: 503, result: null } as MockApiResult)
    })
    expect(result.current.unreadCount).toBe(2)
    expect(requestCount).toHaveBeenCalledTimes(2)

    installDefaultApiMock()
    listItems = [live, original]
    unreadCountValue = 4
    await act(async () => { result.current.refresh() })
    expect(result.current.unreadCount).toBe(4)
  })

  it('does not undo a notification read when the pending confirmation predates it', async () => {
    const original = makeNotification('n-1')
    const live = makeNotification('n-2')
    listItems = [original]
    unreadCountValue = 1
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()

    const { list, count, confirmedCount, requestCount } = deferRefresh()
    act(() => { result.current.refresh() })
    deliverNotification(live)
    await act(async () => {
      list.resolve({ ok: true, result: { items: [original] } } as MockApiResult)
      count.resolve({ ok: true, result: { unreadCount: 1 } } as MockApiResult)
    })
    expect(requestCount).toHaveBeenCalledTimes(2)
    await act(async () => { await result.current.markAsRead(live.id) })
    expect(result.current.unreadCount).toBe(1)

    requestCount.mockResolvedValueOnce({ ok: true, result: { unreadCount: 1 } } as MockApiResult)
    await act(async () => {
      confirmedCount.resolve({ ok: true, result: { unreadCount: 2 } } as MockApiResult)
    })
    expect(result.current.unreadCount).toBe(1)
    expect(requestCount).toHaveBeenCalledTimes(3)
  })

  it('merges optimistic SSE inserts with an in-flight initial fetch instead of dropping server items', async () => {
    let resolveInitial: (value: Awaited<ReturnType<typeof apiCall>>) => void = () => {}
    const existing = Array.from({ length: 15 }, (_, index) => makeNotification(`n-${index + 1}`, 'unread'))
    let serverUnreadCount = existing.length
    mockApiCall.mockImplementation(async (url) => {
      if (url === '/api/notifications/unread-count') {
        return { ok: true, result: { unreadCount: serverUnreadCount } } as MockApiResult
      }
      return new Promise((resolve) => { resolveInitial = resolve }) as ReturnType<typeof apiCall>
    })

    const { result } = renderHook(useNotificationsSse, { wrapper })
    expect(result.current.isLoading).toBe(true)

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: {
          id: 'notifications.notification.created',
          payload: { notification: makeNotification('n-first', 'unread') },
        },
      }))
    })
    await flushMicrotasks()
    expect(result.current.isLoading).toBe(false)
    expect(result.current.notifications.map((n) => n.id)).toEqual(['n-first'])
    expect(result.current.unreadCount).toBe(1)

    serverUnreadCount += 1
    await act(async () => {
      resolveInitial({ ok: true, result: { items: existing } } as Awaited<ReturnType<typeof apiCall>>)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.notifications).toHaveLength(16)
    expect(result.current.notifications[0]?.id).toBe('n-first')
    expect(result.current.notifications[1]?.id).toBe('n-1')
    expect(result.current.notifications[15]?.id).toBe('n-15')
    expect(result.current.unreadCount).toBe(16)
  })

  it('keeps an active item warm in the seen-ID LRU cache across 200+ newer notifications', async () => {
    const activeItem = makeNotification('n-sticky', 'unread')
    listItems = [activeItem]
    unreadCountValue = 1
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()

    // Flood 205 transient items alongside n-sticky so LRU refreshes n-sticky on each fetch
    for (let batch = 0; batch < 21; batch += 1) {
      const transient = Array.from({ length: 10 }, (_, idx) => makeNotification(`n-t-${batch}-${idx}`, 'read'))
      listItems = [...transient, activeItem]
      await act(async () => {
        result.current.refresh()
      })
      await flushMicrotasks()
    }

    // Re-delivering activeItem over SSE must still recognize it as already seen
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: {
          id: 'notifications.notification.created',
          payload: { notification: activeItem },
        },
      }))
    })
    await flushMicrotasks()
    expect(result.current.unreadCount).toBe(1)
  })

  it('does not resurrect a dismissed already-seen item or inflate unreadCount during an in-flight fetch', async () => {
    listItems = [makeNotification('n-2', 'unread'), makeNotification('n-1', 'unread')]
    unreadCountValue = 2
    const { result } = renderHook(useNotificationsSse, { wrapper })
    await flushMicrotasks()

    let resolveFetch: (value: Awaited<ReturnType<typeof apiCall>>) => void = () => {}
    mockApiCall.mockImplementation(async (url) => {
      if (url === '/api/notifications/unread-count') {
        return { ok: true, result: { unreadCount: 1 } } as Awaited<ReturnType<typeof apiCall>>
      }
      return new Promise((resolve) => { resolveFetch = resolve }) as ReturnType<typeof apiCall>
    })

    act(() => {
      result.current.refresh()
    })
    // Re-deliver already-seen n-1 while a refetch that reflects n-1's dismissal is in flight
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
        detail: {
          id: 'notifications.notification.created',
          payload: { notification: makeNotification('n-1', 'unread') },
        },
      }))
    })
    await flushMicrotasks()

    await act(async () => {
      resolveFetch({ ok: true, result: { items: [makeNotification('n-2', 'unread')] } } as Awaited<ReturnType<typeof apiCall>>)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.notifications.map((n) => n.id)).toEqual(['n-2'])
    expect(result.current.unreadCount).toBe(1)
  })
})
