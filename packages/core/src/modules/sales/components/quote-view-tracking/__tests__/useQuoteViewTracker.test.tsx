/** @jest-environment jsdom */

type MockResponse = { ok: boolean; status: number; result: unknown; response: Record<string, never>; cacheStatus: null }
type Responder = (url: string, body: Record<string, unknown>) => MockResponse

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

import { act, renderHook } from '@testing-library/react'
import { useQuoteViewTracker } from '../useQuoteViewTracker'
import type { QuoteViewTrackingBlock, QuoteViewTrackingRefetchResult } from '../types'

const TOKEN = '6f1c8a0e-4b7a-4f7a-9a52-1f0c3f1b2a10'
const START_URL = '/api/sales/quote-views'
const OBJECTION_URL = '/api/sales/quote-views/objections'

let clock = 0
let visibility: DocumentVisibilityState = 'visible'

function reply(status: number, result: unknown = null): MockResponse {
  return { ok: status >= 200 && status < 300, status, result, response: {}, cacheStatus: null }
}

function block(overrides: Partial<QuoteViewTrackingBlock> = {}): QuoteViewTrackingBlock {
  return {
    mode: 'notice',
    controllerName: 'Acme',
    privacyPolicyUrl: null,
    retentionDays: 180,
    objected: false,
    ...overrides,
  }
}

function useResponder(responder: Responder) {
  apiCallMock.mockImplementation(async (url: string, init: RequestInit) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    return responder(url, body)
  })
}

const defaultResponder: Responder = (url) => {
  if (url === START_URL) return reply(201, { viewId: 'view-1', secret: 'secret-1', pulseSeconds: 10 })
  if (url.endsWith('/pulse')) return reply(200, { accepted: true })
  return reply(204)
}

function stallUntilAborted(init: RequestInit): Promise<MockResponse> {
  return new Promise<MockResponse>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
  })
}

function useStalledResponder(isStalled: (url: string) => boolean) {
  apiCallMock.mockImplementation(async (url: string, init: RequestInit) => {
    if (isStalled(url)) return stallUntilAborted(init)
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    return defaultResponder(url, body)
  })
}

function callsTo(suffix: string) {
  return apiCallMock.mock.calls.filter(([url]) => typeof url === 'string' && url.endsWith(suffix))
}

function bodyOf(call: unknown[]): Record<string, unknown> {
  const init = call[1] as RequestInit
  return JSON.parse(String(init.body)) as Record<string, unknown>
}

function startCalls() {
  return apiCallMock.mock.calls.filter(([url]) => url === START_URL)
}

async function flush() {
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve()
  }
}

async function advance(seconds: number) {
  for (let index = 0; index < seconds; index += 1) {
    clock += 1000
    await act(async () => {
      jest.advanceTimersByTime(1000)
      await flush()
    })
  }
}

async function setVisibility(next: DocumentVisibilityState) {
  visibility = next
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
  })
}

function renderTracker(viewTracking: QuoteViewTrackingBlock, refetch?: () => Promise<QuoteViewTrackingRefetchResult>) {
  const refetchViewTracking = jest.fn(refetch ?? (async () => ({ status: 'ok' as const, viewTracking })))
  const hook = renderHook(() =>
    useQuoteViewTracker({
      viewTracking,
      startUrl: START_URL,
      startBody: { token: TOKEN },
      objectionUrl: OBJECTION_URL,
      objectionBody: { token: TOKEN },
      refetchViewTracking,
    }),
  )
  return { ...hook, refetchViewTracking }
}

describe('useQuoteViewTracker', () => {
  beforeEach(() => {
    clock = 0
    visibility = 'visible'
    jest.useFakeTimers({ doNotFake: ['performance'] })
    jest.spyOn(performance, 'now').mockImplementation(() => clock)
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
    Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => false })
    apiCallMock.mockReset()
    useResponder(defaultResponder)
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('starts lazily once 3 s of active time accumulated, with the tick-credited counters', async () => {
    renderTracker(block())
    await advance(2)
    expect(startCalls()).toHaveLength(0)
    await advance(1)
    expect(startCalls()).toHaveLength(1)
    expect(bodyOf(startCalls()[0])).toEqual({ token: TOKEN, activeSeconds: 3, tabSeconds: 3, maxScrollPercent: 0 })
  })

  it('credits a delayed tick by its real delta capped at 2 s', async () => {
    renderTracker(block())
    clock += 5000
    await act(async () => {
      jest.advanceTimersByTime(1000)
      await flush()
    })
    expect(startCalls()).toHaveLength(0)
    await advance(1)
    expect(startCalls()).toHaveLength(1)
    expect(bodyOf(startCalls()[0])).toMatchObject({ activeSeconds: 3, tabSeconds: 3 })
  })

  it('stops crediting active time 30 s after the last activity signal while tab time keeps counting', async () => {
    renderTracker(block())
    await advance(43)
    await setVisibility('hidden')
    const pulses = callsTo('/pulse')
    const finalPulse = pulses[pulses.length - 1]
    expect(bodyOf(finalPulse)).toMatchObject({ activeSeconds: 30, tabSeconds: 43 })
    expect((finalPulse[1] as RequestInit).keepalive).toBe(true)
  })

  it('counts passive reading for 30 s after the page becomes visible again', async () => {
    renderTracker(block())
    await advance(3)
    await setVisibility('hidden')
    await advance(100)
    await setVisibility('visible')
    await advance(40)
    await setVisibility('hidden')
    const pulses = callsTo('/pulse')
    expect(bodyOf(pulses[pulses.length - 1])).toMatchObject({ activeSeconds: 33, tabSeconds: 43 })
  })

  it('never starts when navigator.webdriver is true', async () => {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => true })
    renderTracker(block())
    await advance(20)
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('sends nothing in consent mode before Allow and drops print and scroll seen before it', async () => {
    const { result } = renderTracker(block({ mode: 'consent' }))
    await act(async () => {
      window.dispatchEvent(new Event('scroll'))
      window.dispatchEvent(new Event('beforeprint'))
    })
    await advance(20)
    expect(apiCallMock).not.toHaveBeenCalled()
    act(() => result.current.allow())
    await advance(3)
    expect(startCalls()).toHaveLength(1)
    expect(bodyOf(startCalls()[0])).toEqual({ token: TOKEN, activeSeconds: 3, tabSeconds: 3, maxScrollPercent: 0, consent: true })
  })

  it('measures the viewport visible at Allow so a one-screen quote records its scroll depth', async () => {
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, get: () => 500 })
    try {
      const { result } = renderTracker(block({ mode: 'consent' }))
      act(() => result.current.allow())
      await advance(3)
      expect(startCalls()).toHaveLength(1)
      expect(bodyOf(startCalls()[0])).toMatchObject({ maxScrollPercent: 100, consent: true })
    } finally {
      Reflect.deleteProperty(document.documentElement, 'scrollHeight')
    }
  })

  it('buffers a print before the start and sends it in the start body in notice mode', async () => {
    renderTracker(block())
    await act(async () => {
      window.dispatchEvent(new Event('beforeprint'))
    })
    await advance(3)
    expect(bodyOf(startCalls()[0])).toMatchObject({ printed: true })
  })

  it('sends printed with an immediate pulse once the visit exists', async () => {
    renderTracker(block())
    await advance(3)
    await act(async () => {
      window.dispatchEvent(new Event('beforeprint'))
      await flush()
    })
    const pulses = callsTo('/pulse')
    expect(pulses).toHaveLength(1)
    expect(bodyOf(pulses[0])).toMatchObject({ printed: true, secret: 'secret-1' })
  })

  it('defers a print seen while a pulse is in flight to the next pulse instead of overlapping it', async () => {
    let releasePulse: (response: MockResponse) => void = () => {}
    let holdPulse = false
    apiCallMock.mockImplementation(async (url: string, init: RequestInit) => {
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
      if (holdPulse && url.endsWith('/pulse')) {
        holdPulse = false
        return new Promise<MockResponse>((resolve) => {
          releasePulse = resolve
        })
      }
      return defaultResponder(url, body)
    })
    renderTracker(block())
    await advance(3)
    holdPulse = true
    await advance(10)
    expect(callsTo('/pulse')).toHaveLength(1)
    await act(async () => {
      window.dispatchEvent(new Event('beforeprint'))
      await flush()
    })
    expect(callsTo('/pulse')).toHaveLength(1)
    expect(bodyOf(callsTo('/pulse')[0])).not.toHaveProperty('printed')
    await act(async () => {
      releasePulse(reply(200, { accepted: true }))
      await flush()
    })
    await advance(10)
    const pulses = callsTo('/pulse')
    expect(pulses).toHaveLength(2)
    expect(bodyOf(pulses[1])).toMatchObject({ printed: true })
  })

  it('sends a keepalive final pulse with the time read so far when it unmounts with an open visit', async () => {
    const { unmount } = renderTracker(block())
    await advance(3)
    await advance(4)
    expect(callsTo('/pulse')).toHaveLength(0)
    clock += 500
    await act(async () => {
      unmount()
      await flush()
    })
    const pulses = callsTo('/pulse')
    expect(pulses).toHaveLength(1)
    expect((pulses[0][1] as RequestInit).keepalive).toBe(true)
    expect((pulses[0][1] as RequestInit).signal).toBeUndefined()
    expect(bodyOf(pulses[0])).toMatchObject({ secret: 'secret-1', activeSeconds: 7, tabSeconds: 7 })
  })

  it('sends no final pulse on unmount before the visit exists', async () => {
    const { unmount } = renderTracker(block())
    await advance(2)
    await act(async () => {
      unmount()
      await flush()
    })
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('pulses every 10 s while active and every 60 s while idle', async () => {
    renderTracker(block())
    await advance(3)
    await advance(10)
    expect(callsTo('/pulse')).toHaveLength(1)
    await advance(10)
    expect(callsTo('/pulse')).toHaveLength(2)
    await advance(20)
    const afterIdle = callsTo('/pulse').length
    await advance(59)
    expect(callsTo('/pulse').length - afterIdle).toBeLessThanOrEqual(1)
    await advance(61)
    expect(callsTo('/pulse').length - afterIdle).toBeGreaterThanOrEqual(2)
    expect(callsTo('/pulse').length - afterIdle).toBeLessThanOrEqual(3)
  })

  it('passes referrerPolicy no-referrer on every tracking request', async () => {
    const { result } = renderTracker(block())
    await advance(14)
    await act(async () => {
      await result.current.object()
    })
    expect(apiCallMock.mock.calls.length).toBeGreaterThanOrEqual(3)
    apiCallMock.mock.calls.forEach((call) => {
      expect((call[1] as RequestInit).referrerPolicy).toBe('no-referrer')
    })
  })

  it('calls discard after Allow once the visit exists, then stops all requests', async () => {
    const { result } = renderTracker(block({ mode: 'consent' }))
    act(() => result.current.allow())
    await advance(4)
    await act(async () => {
      await result.current.object()
    })
    expect(callsTo('/view-1/discard')).toHaveLength(1)
    expect(bodyOf(callsTo('/view-1/discard')[0])).toEqual({ secret: 'secret-1' })
    expect(result.current.decision).toBe('objected')
    const total = apiCallMock.mock.calls.length
    await advance(30)
    await setVisibility('hidden')
    expect(apiCallMock.mock.calls.length).toBe(total)
  })

  it('calls the objection route when recording is stopped before the visit row exists', async () => {
    const { result } = renderTracker(block({ mode: 'consent' }))
    act(() => result.current.allow())
    await advance(1)
    await act(async () => {
      await result.current.object()
    })
    expect(apiCallMock.mock.calls.map(([url]) => url)).toEqual([OBJECTION_URL])
    expect(bodyOf(apiCallMock.mock.calls[0])).toEqual({ token: TOKEN })
    await advance(10)
    expect(apiCallMock.mock.calls).toHaveLength(1)
  })

  it('falls back to the objection route when discard answers 404 for an erased visit', async () => {
    useResponder((url) => (url.endsWith('/discard') ? reply(404, { error: 'x' }) : defaultResponder(url, {})))
    const { result } = renderTracker(block())
    await advance(4)
    let saved = false
    await act(async () => {
      saved = await result.current.object()
    })
    expect(callsTo('/view-1/discard')).toHaveLength(1)
    const objections = apiCallMock.mock.calls.filter(([url]) => url === OBJECTION_URL)
    expect(objections).toHaveLength(1)
    expect(bodyOf(objections[0])).toEqual({ token: TOKEN })
    expect(saved).toBe(true)
    expect(result.current.decision).toBe('objected')
    expect(result.current.viewTracking?.objected).toBe(true)
  })

  it('reports the fallback objection result when discard answers 404', async () => {
    let objectionStatus = 404
    useResponder((url) => {
      if (url.endsWith('/discard')) return reply(404, { error: 'x' })
      if (url === OBJECTION_URL) return reply(objectionStatus, { error: 'x' })
      return defaultResponder(url, {})
    })
    const invalid = renderTracker(block())
    await advance(4)
    await act(async () => {
      await invalid.result.current.object()
    })
    expect(invalid.result.current.linkInvalid).toBe(true)
    expect(invalid.result.current.choiceNotSaved).toBe(false)
    invalid.unmount()

    objectionStatus = 503
    const unsaved = renderTracker(block())
    await advance(4)
    let saved = true
    await act(async () => {
      saved = await unsaved.result.current.object()
    })
    expect(saved).toBe(false)
    expect(unsaved.result.current.choiceNotSaved).toBe(true)
    expect(unsaved.result.current.linkInvalid).toBe(false)
    expect(unsaved.result.current.decision).toBe('none')
  })

  it('keeps the buttons and reports choiceNotSaved when the objection answers 503', async () => {
    useResponder((url) => (url === OBJECTION_URL ? reply(503, { error: 'x' }) : defaultResponder(url, {})))
    const { result } = renderTracker(block())
    let saved = true
    await act(async () => {
      saved = await result.current.object()
    })
    expect(saved).toBe(false)
    expect(result.current.choiceNotSaved).toBe(true)
    expect(result.current.decision).toBe('none')
    await advance(10)
    expect(startCalls()).toHaveLength(0)
  })

  it('aborts a stalled pulse after 10 s so the next pulse is not blocked', async () => {
    let stallPulses = false
    useStalledResponder((url) => stallPulses && url.endsWith('/pulse'))
    renderTracker(block())
    await advance(3)
    stallPulses = true
    await advance(10)
    expect(callsTo('/pulse')).toHaveLength(1)
    const firstSignal = (callsTo('/pulse')[0][1] as RequestInit).signal
    expect(firstSignal?.aborted).toBe(false)
    stallPulses = false
    await advance(9)
    expect(callsTo('/pulse')).toHaveLength(1)
    await advance(2)
    expect(firstSignal?.aborted).toBe(true)
    expect(callsTo('/pulse')).toHaveLength(2)
  })

  it('aborts a stalled start after 10 s and retries it later', async () => {
    let stallStart = true
    useStalledResponder((url) => stallStart && url === START_URL)
    const { result } = renderTracker(block())
    await advance(3)
    expect(startCalls()).toHaveLength(1)
    stallStart = false
    await advance(10)
    expect((startCalls()[0][1] as RequestInit).signal?.aborted).toBe(true)
    expect(startCalls()).toHaveLength(1)
    await advance(11)
    expect(startCalls()).toHaveLength(2)
    expect(result.current.hasVisit).toBe(true)
  })

  it('reports choiceNotSaved when the objection request times out', async () => {
    useStalledResponder((url) => url === OBJECTION_URL)
    const { result } = renderTracker(block())
    let pending: Promise<boolean> = Promise.resolve(true)
    await act(async () => {
      pending = result.current.object()
      await flush()
    })
    expect(result.current.busy).toBe(true)
    await advance(10)
    let saved = true
    await act(async () => {
      saved = await pending
    })
    expect(saved).toBe(false)
    expect(result.current.choiceNotSaved).toBe(true)
    expect(result.current.busy).toBe(false)
    expect(result.current.decision).toBe('none')
  })

  it('stops for the page load on a 204 start and re-fetches the block once', async () => {
    useResponder((url) => (url === START_URL ? reply(204) : defaultResponder(url, {})))
    const { refetchViewTracking } = renderTracker(block(), async () => ({
      status: 'ok',
      viewTracking: block({ objected: true }),
    }))
    await advance(3)
    expect(startCalls()).toHaveLength(1)
    expect(refetchViewTracking).toHaveBeenCalledTimes(1)
    await advance(30)
    expect(startCalls()).toHaveLength(1)
  })

  it('marks the link invalid on a 404 start', async () => {
    useResponder((url) => (url === START_URL ? reply(404) : defaultResponder(url, {})))
    const { result } = renderTracker(block())
    await advance(3)
    expect(result.current.linkInvalid).toBe(true)
    await advance(10)
    expect(startCalls()).toHaveLength(1)
  })

  it('asks apiCall to return 401 and 403 instead of redirecting on every tracking request', async () => {
    const { result } = renderTracker(block())
    await advance(14)
    await act(async () => {
      await result.current.object()
    })
    expect(apiCallMock.mock.calls.length).toBeGreaterThanOrEqual(3)
    apiCallMock.mock.calls.forEach((call) => {
      const headers = (call[1] as RequestInit).headers as Record<string, string>
      expect(headers['x-om-forbidden-redirect']).toBe('0')
      expect(headers['x-om-unauthorized-redirect']).toBe('0')
    })
  })

  it('stops for the page load on a 403 start instead of retrying it', async () => {
    useResponder((url) => (url === START_URL ? reply(403, { error: 'x' }) : defaultResponder(url, {})))
    const { result, refetchViewTracking } = renderTracker(block())
    await advance(3)
    expect(startCalls()).toHaveLength(1)
    expect(result.current.recordingStopped).toBe(true)
    expect(result.current.linkInvalid).toBe(false)
    await advance(60)
    expect(startCalls()).toHaveLength(1)
    expect(refetchViewTracking).not.toHaveBeenCalled()
  })

  it('reports choiceNotSaved when the objection answers 403', async () => {
    useResponder((url) => (url === OBJECTION_URL ? reply(403, { error: 'x' }) : defaultResponder(url, {})))
    const { result } = renderTracker(block())
    let saved = true
    await act(async () => {
      saved = await result.current.object()
    })
    expect(saved).toBe(false)
    expect(result.current.choiceNotSaved).toBe(true)
    expect(result.current.linkInvalid).toBe(false)
    expect(result.current.decision).toBe('none')
  })

  it('reports choiceNotSaved when discard answers 403 for an open visit', async () => {
    useResponder((url) => (url.endsWith('/discard') ? reply(403, { error: 'x' }) : defaultResponder(url, {})))
    const { result } = renderTracker(block())
    await advance(4)
    let saved = true
    await act(async () => {
      saved = await result.current.object()
    })
    expect(saved).toBe(false)
    expect(result.current.choiceNotSaved).toBe(true)
    expect(apiCallMock.mock.calls.filter(([url]) => url === OBJECTION_URL)).toHaveLength(0)
  })

  it('reports recordingStopped after Allow when a 204 start is not explained by the re-fetched block', async () => {
    useResponder((url) => (url === START_URL ? reply(204) : defaultResponder(url, {})))
    const consentBlock = block({ mode: 'consent' })
    const { result, refetchViewTracking } = renderTracker(consentBlock)
    expect(result.current.recordingStopped).toBe(false)
    act(() => result.current.allow())
    await advance(3)
    expect(refetchViewTracking).toHaveBeenCalledTimes(1)
    expect(result.current.decision).toBe('allowed')
    expect(result.current.viewTracking).toEqual(consentBlock)
    expect(result.current.recordingStopped).toBe(true)
    await advance(30)
    expect(startCalls()).toHaveLength(1)
  })

  it('keeps recordingStopped false while the visit is being recorded', async () => {
    const { result } = renderTracker(block({ mode: 'consent' }))
    act(() => result.current.allow())
    await advance(14)
    expect(result.current.hasVisit).toBe(true)
    expect(result.current.recordingStopped).toBe(false)
  })

  it('restarts a new visit after { accepted: false } in notice mode with fresh counters', async () => {
    let accepted = false
    useResponder((url) => {
      if (url.endsWith('/pulse')) return reply(200, { accepted })
      return defaultResponder(url, {})
    })
    const { refetchViewTracking } = renderTracker(block())
    await advance(13)
    expect(callsTo('/pulse')).toHaveLength(1)
    expect(refetchViewTracking).toHaveBeenCalledTimes(1)
    accepted = true
    await advance(2)
    expect(startCalls()).toHaveLength(1)
    await advance(1)
    expect(startCalls()).toHaveLength(2)
    expect(bodyOf(startCalls()[1])).toMatchObject({ activeSeconds: 3, tabSeconds: 3 })
  })

  it('restarts with consent: true after expiry in consent mode once consent was given', async () => {
    let accepted = false
    useResponder((url) => {
      if (url.endsWith('/pulse')) return reply(200, { accepted })
      return defaultResponder(url, {})
    })
    const { result } = renderTracker(block({ mode: 'consent' }))
    act(() => result.current.allow())
    await advance(13)
    accepted = true
    await advance(3)
    expect(startCalls()).toHaveLength(2)
    expect(bodyOf(startCalls()[1])).toMatchObject({ consent: true })
  })

  it('stops when the re-fetch after { accepted: false } reports mode off', async () => {
    useResponder((url) => (url.endsWith('/pulse') ? reply(200, { accepted: false }) : defaultResponder(url, {})))
    renderTracker(block(), async () => ({ status: 'ok', viewTracking: block({ mode: 'off' }) }))
    await advance(13)
    const total = apiCallMock.mock.calls.length
    await advance(30)
    expect(apiCallMock.mock.calls.length).toBe(total)
  })

  it('does not restart after a rejected pulse lands while a discard answering 503 is in flight', async () => {
    let resolvePulse: (response: MockResponse) => void = () => undefined
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/pulse')) return new Promise<MockResponse>((resolve) => { resolvePulse = resolve })
      if (url.endsWith('/discard')) return reply(503, { error: 'x' })
      return defaultResponder(url, {})
    })
    const { result, refetchViewTracking } = renderTracker(block())
    await advance(13)
    expect(callsTo('/pulse')).toHaveLength(1)
    let saved = true
    await act(async () => {
      saved = await result.current.object()
    })
    expect(saved).toBe(false)
    expect(callsTo('/view-1/discard')).toHaveLength(1)
    await act(async () => {
      resolvePulse(reply(200, { accepted: false }))
      await flush()
    })
    await advance(30)
    await setVisibility('hidden')
    expect(startCalls()).toHaveLength(1)
    expect(callsTo('/pulse')).toHaveLength(1)
    expect(refetchViewTracking).not.toHaveBeenCalled()
    expect(result.current.choiceNotSaved).toBe(true)
  })

  it('does not restart when the re-fetch after a rejected pulse resolves after recording was stopped', async () => {
    useResponder((url) => {
      if (url.endsWith('/pulse')) return reply(200, { accepted: false })
      if (url === OBJECTION_URL) return reply(503, { error: 'x' })
      return defaultResponder(url, {})
    })
    let resolveRefetch: (value: QuoteViewTrackingRefetchResult) => void = () => undefined
    const { result } = renderTracker(block(), () => new Promise((resolve) => { resolveRefetch = resolve }))
    await advance(13)
    expect(callsTo('/pulse')).toHaveLength(1)
    await act(async () => {
      await result.current.object()
    })
    await act(async () => {
      resolveRefetch({ status: 'ok', viewTracking: block() })
      await flush()
    })
    await advance(30)
    expect(startCalls()).toHaveLength(1)
    expect(callsTo('/pulse')).toHaveLength(1)
  })

  it('keeps its cumulative counters after a 429 pulse and sends them on the next one', async () => {
    let pulseCount = 0
    useResponder((url) => {
      if (url.endsWith('/pulse')) {
        pulseCount += 1
        return pulseCount === 1 ? reply(429, { error: 'rate' }) : reply(200, { accepted: true })
      }
      return defaultResponder(url, {})
    })
    renderTracker(block())
    await advance(23)
    const pulses = callsTo('/pulse')
    expect(pulses).toHaveLength(2)
    const first = bodyOf(pulses[0])
    const second = bodyOf(pulses[1])
    expect(first).toMatchObject({ activeSeconds: 13, tabSeconds: 13 })
    expect(second).toMatchObject({ activeSeconds: 23, tabSeconds: 23 })
  })

  it('attaches no interval and no listeners when the mode is off or the quote was objected', () => {
    const addListener = jest.spyOn(window, 'addEventListener')
    renderTracker(block({ mode: 'off' }))
    renderTracker(block({ objected: true }))
    expect(jest.getTimerCount()).toBe(0)
    expect(addListener.mock.calls.map(([eventName]) => eventName)).not.toEqual(expect.arrayContaining(['beforeprint']))
  })

  it('attaches the interval in consent mode before Allow', () => {
    renderTracker(block({ mode: 'consent' }))
    expect(jest.getTimerCount()).toBe(1)
  })

  it('does nothing when the mode is off or the quote was objected', async () => {
    renderTracker(block({ mode: 'off' }))
    renderTracker(block({ objected: true }))
    await advance(20)
    expect(apiCallMock).not.toHaveBeenCalled()
  })
})
