/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react'
import { usePortalEventBridge } from '../usePortalEventBridge'
import { PORTAL_BRIDGE_RECONNECTED_EVENT_ID, PORTAL_EVENT_DOM_NAME } from '../usePortalAppEvent'
import {
  clearPortalBridgeHealth,
  PORTAL_BRIDGE_STATUS_DOM_NAME,
  readPortalBridgeHealth,
  type PortalBridgeStatusDetail,
} from '../portalBridgeStatus'

class EventSourceMock {
  static instances: EventSourceMock[] = []

  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  close = jest.fn()
  readonly url: string

  constructor(url: string | URL) {
    this.url = String(url)
    EventSourceMock.instances.push(this)
  }
}

describe('usePortalEventBridge health lifecycle', () => {
  const originalEventSource = globalThis.window?.EventSource

  beforeEach(() => {
    jest.clearAllMocks()
    EventSourceMock.instances = []
    clearPortalBridgeHealth()
    ;(window as unknown as { EventSource?: typeof EventSource }).EventSource = EventSourceMock as unknown as typeof EventSource
  })

  afterEach(() => {
    clearPortalBridgeHealth()
    if (typeof originalEventSource === 'undefined') {
      delete (window as unknown as { EventSource?: typeof EventSource }).EventSource
    } else {
      ;(window as unknown as { EventSource?: typeof EventSource }).EventSource = originalEventSource
    }
  })

  it('publishes healthy on open and unhealthy when the bridge unmounts', () => {
    const statuses: boolean[] = []
    const handleStatus = (event: Event) => {
      statuses.push((event as CustomEvent<PortalBridgeStatusDetail>).detail.healthy)
    }
    window.addEventListener(PORTAL_BRIDGE_STATUS_DOM_NAME, handleStatus)

    const { unmount } = renderHook(() => usePortalEventBridge())
    const source = EventSourceMock.instances[0]
    expect(source).toBeDefined()

    act(() => {
      source.onopen?.(new Event('open'))
    })
    expect(readPortalBridgeHealth()).toBe(true)

    unmount()

    expect(source.close).toHaveBeenCalledTimes(1)
    expect(readPortalBridgeHealth()).toBe(false)
    expect(statuses).toEqual([true, false])
    window.removeEventListener(PORTAL_BRIDGE_STATUS_DOM_NAME, handleStatus)
  })

  it('prefixes the portal SSE endpoint with NEXT_PUBLIC_OM_BASE_PATH when configured', () => {
    const prev = process.env.NEXT_PUBLIC_OM_BASE_PATH
    process.env.NEXT_PUBLIC_OM_BASE_PATH = '/app'
    try {
      const { unmount } = renderHook(() => usePortalEventBridge())
      expect(EventSourceMock.instances[0]?.url).toBe('/app/api/customer_accounts/portal/events/stream')
      unmount()
    } finally {
      if (prev === undefined) delete process.env.NEXT_PUBLIC_OM_BASE_PATH
      else process.env.NEXT_PUBLIC_OM_BASE_PATH = prev
    }
  })

  it('retries with backoff on initial 503 error and emits portal reconnect signal after recovering from an established drop', () => {
    jest.useFakeTimers()
    const receivedIds: string[] = []
    const handleEvent = (event: Event) => {
      receivedIds.push((event as CustomEvent<{ id: string }>).detail.id)
    }
    window.addEventListener(PORTAL_EVENT_DOM_NAME, handleEvent)

    try {
      const { unmount } = renderHook(() => usePortalEventBridge())
      const initialSource = EventSourceMock.instances[0]
      expect(initialSource).toBeDefined()

      // Initial 503 before onopen follows retry path.
      act(() => initialSource.onerror?.(new Event('error')))
      expect(initialSource.close).toHaveBeenCalledTimes(1)
      expect(readPortalBridgeHealth()).toBe(false)
      act(() => jest.advanceTimersByTime(1_000))
      expect(EventSourceMock.instances).toHaveLength(2)

      const connectedSource = EventSourceMock.instances[1]
      act(() => connectedSource.onopen?.(new Event('open')))
      expect(readPortalBridgeHealth()).toBe(true)
      expect(receivedIds).toEqual([])

      // Transport disconnect -> 503 retry -> recovery emits reconnect signal.
      act(() => connectedSource.onerror?.(new Event('error')))
      expect(readPortalBridgeHealth()).toBe(false)
      act(() => jest.advanceTimersByTime(1_000))
      expect(EventSourceMock.instances).toHaveLength(3)
      act(() => EventSourceMock.instances[2].onerror?.(new Event('error')))
      act(() => jest.advanceTimersByTime(2_000))
      expect(EventSourceMock.instances).toHaveLength(4)
      act(() => EventSourceMock.instances[3].onopen?.(new Event('open')))

      expect(readPortalBridgeHealth()).toBe(true)
      expect(receivedIds).toEqual([PORTAL_BRIDGE_RECONNECTED_EVENT_ID])
      unmount()
    } finally {
      window.removeEventListener(PORTAL_EVENT_DOM_NAME, handleEvent)
      jest.useRealTimers()
    }
  })
})
