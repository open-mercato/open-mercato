/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { APP_EVENT_DOM_NAME, BRIDGE_RECONNECTED_EVENT_ID } from '../useAppEvent'
import { useEventBridge } from '../eventBridge'

class EventSourceMock {
  static instances: EventSourceMock[] = []

  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  close = jest.fn()
  readonly url: string
  readonly options: EventSourceInit | undefined
  readonly cookiesAtCreation: string

  constructor(url: string | URL, options?: EventSourceInit) {
    this.url = String(url)
    this.options = options
    this.cookiesAtCreation = document.cookie
    EventSourceMock.instances.push(this)
  }
}

describe('useEventBridge connection lifecycle', () => {
  const originalEventSource = globalThis.window?.EventSource
  const originalVisibilityState = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  let visibilityState: DocumentVisibilityState

  beforeEach(() => {
    jest.useFakeTimers()
    jest.clearAllMocks()
    EventSourceMock.instances = []
    visibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    })
    ;(window as unknown as { EventSource?: typeof EventSource }).EventSource = EventSourceMock as unknown as typeof EventSource
  })

  afterEach(() => {
    jest.useRealTimers()
    if (originalVisibilityState) Object.defineProperty(document, 'visibilityState', originalVisibilityState)
    if (typeof originalEventSource === 'undefined') {
      delete (window as unknown as { EventSource?: typeof EventSource }).EventSource
    } else {
      ;(window as unknown as { EventSource?: typeof EventSource }).EventSource = originalEventSource
    }
  })

  it('keeps a healthy connection alive when heartbeat messages arrive', () => {
    const { unmount } = renderHook(() => useEventBridge())
    const source = EventSourceMock.instances[0]

    act(() => source.onopen?.(new Event('open')))
    act(() => {
      jest.advanceTimersByTime(30_000)
      source.onmessage?.(new MessageEvent('message', { data: ':heartbeat' }))
      jest.advanceTimersByTime(44_999)
    })

    expect(source.close).not.toHaveBeenCalled()
    expect(EventSourceMock.instances).toHaveLength(1)
    unmount()
  })

  it('prefixes the SSE endpoint with NEXT_PUBLIC_OM_BASE_PATH when configured', () => {
    const prev = process.env.NEXT_PUBLIC_OM_BASE_PATH
    process.env.NEXT_PUBLIC_OM_BASE_PATH = '/app'
    try {
      const { unmount } = renderHook(() => useEventBridge())
      expect(EventSourceMock.instances[0]?.url).toBe('/app/api/events/stream')
      unmount()
    } finally {
      if (prev === undefined) delete process.env.NEXT_PUBLIC_OM_BASE_PATH
      else process.env.NEXT_PUBLIC_OM_BASE_PATH = prev
    }
  })

  it('releases the connection while hidden and reconnects when visible', () => {
    const { unmount } = renderHook(() => useEventBridge())
    const source = EventSourceMock.instances[0]
    act(() => source.onopen?.(new Event('open')))

    act(() => {
      visibilityState = 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(source.close).toHaveBeenCalledTimes(1)

    act(() => {
      jest.advanceTimersByTime(60_000)
    })
    expect(EventSourceMock.instances).toHaveLength(1)

    act(() => {
      visibilityState = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(EventSourceMock.instances).toHaveLength(2)
    unmount()
  })

  it('reconnects immediately with current cookies when organization scope changes', () => {
    document.cookie = 'om_selected_org=org-before; path=/'
    const { unmount } = renderHook(() => useEventBridge())
    const firstSource = EventSourceMock.instances[0]
    act(() => firstSource.onopen?.(new Event('open')))

    document.cookie = 'om_selected_org=org-after; path=/'
    act(() => {
      emitOrganizationScopeChanged({ organizationId: 'org-after', tenantId: 'tenant-1' })
    })

    expect(firstSource.close).toHaveBeenCalledTimes(1)
    expect(EventSourceMock.instances).toHaveLength(2)
    const replacementSource = EventSourceMock.instances[1]
    expect(replacementSource.url).toBe('/api/events/stream')
    expect(replacementSource.options).toEqual({ withCredentials: true })
    expect(replacementSource.cookiesAtCreation).toContain('om_selected_org=org-after')
    act(() => firstSource.onerror?.(new Event('error')))
    expect(replacementSource.close).not.toHaveBeenCalled()
    expect(EventSourceMock.instances).toHaveLength(2)
    unmount()
  })

  it('keeps the open stream when the scope signal does not change the scope cookies', () => {
    document.cookie = 'om_selected_org=org-same; path=/'
    document.cookie = 'om_selected_tenant=tenant-1; path=/'
    const { unmount } = renderHook(() => useEventBridge())
    const source = EventSourceMock.instances[0]
    act(() => source.onopen?.(new Event('open')))

    act(() => {
      emitOrganizationScopeChanged({ organizationId: 'org-same', tenantId: 'tenant-1' })
    })

    expect(source.close).not.toHaveBeenCalled()
    expect(EventSourceMock.instances).toHaveLength(1)
    unmount()
  })

  it('prefixes the SSE endpoint with NEXT_PUBLIC_OM_BASE_PATH when configured', () => {
    const prev = process.env.NEXT_PUBLIC_OM_BASE_PATH
    process.env.NEXT_PUBLIC_OM_BASE_PATH = '/app'
    try {
      const { unmount } = renderHook(() => useEventBridge())
      expect(EventSourceMock.instances[0]?.url).toBe('/app/api/events/stream')
      unmount()
    } finally {
      if (prev === undefined) delete process.env.NEXT_PUBLIC_OM_BASE_PATH
      else process.env.NEXT_PUBLIC_OM_BASE_PATH = prev
    }
  })

  it('retries with backoff on initial 503 error and emits reconnect signal after recovering from an established stream drop', () => {
    const receivedIds: string[] = []
    const handleEvent = (event: Event) => {
      receivedIds.push((event as CustomEvent<{ id: string }>).detail.id)
    }
    window.addEventListener(APP_EVENT_DOM_NAME, handleEvent)

    const { unmount } = renderHook(() => useEventBridge())
    const initialSource = EventSourceMock.instances[0]
    expect(initialSource).toBeDefined()

    // Initial 503 before onopen triggers exponential retry without spurious reconnect event.
    act(() => initialSource.onerror?.(new Event('error')))
    expect(initialSource.close).toHaveBeenCalledTimes(1)
    act(() => jest.advanceTimersByTime(1_000))
    expect(EventSourceMock.instances).toHaveLength(2)

    const connectedSource = EventSourceMock.instances[1]
    act(() => connectedSource.onopen?.(new Event('open')))
    expect(receivedIds).toEqual([])

    // Transport disconnect closes active stream, retry hits 503 once, then recovers and emits BRIDGE_RECONNECTED_EVENT_ID.
    act(() => connectedSource.onerror?.(new Event('error')))
    act(() => jest.advanceTimersByTime(1_000))
    expect(EventSourceMock.instances).toHaveLength(3)
    act(() => EventSourceMock.instances[2].onerror?.(new Event('error')))
    act(() => jest.advanceTimersByTime(2_000))
    expect(EventSourceMock.instances).toHaveLength(4)
    act(() => EventSourceMock.instances[3].onopen?.(new Event('open')))

    expect(receivedIds).toEqual([BRIDGE_RECONNECTED_EVENT_ID])
    window.removeEventListener(APP_EVENT_DOM_NAME, handleEvent)
    unmount()
  })
})
