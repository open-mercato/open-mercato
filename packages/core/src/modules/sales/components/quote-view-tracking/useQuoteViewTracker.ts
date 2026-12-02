"use client"

import * as React from 'react'
import { apiCall, type ApiCallResult } from '@open-mercato/ui/backend/utils/apiCall'
import type {
  QuoteViewTrackerApi,
  QuoteViewTrackerDecision,
  QuoteViewTrackerOptions,
  QuoteViewTrackingBlock,
  QuoteViewTrackingRefetchResult,
} from './types'

export const QUOTE_VIEW_TICK_MS = 1000
export const QUOTE_VIEW_MAX_TICK_DELTA_S = 2
export const QUOTE_VIEW_IDLE_AFTER_S = 30
export const QUOTE_VIEW_READ_THRESHOLD_S = 3
export const QUOTE_VIEW_PULSE_S = 10
export const QUOTE_VIEW_IDLE_PULSE_S = 60
export const QUOTE_VIEW_DEFAULT_PULSE_BASE_URL = '/api/sales/quote-views'

const ACTIVITY_EVENTS = ['scroll', 'wheel', 'keydown', 'pointerdown', 'pointermove', 'touchstart'] as const

type StartResponse = { viewId?: unknown; secret?: unknown; pulseSeconds?: unknown }
type PulseResponse = { accepted?: unknown }

type TrackerRuntime = {
  activeSeconds: number
  tabSeconds: number
  maxScrollPercent: number
  lastTickAt: number
  lastActivityAt: number
  lastPulseAt: number
  nextStartAt: number
  counting: boolean
  consentGiven: boolean
  stopped: boolean
  visitId: string | null
  secret: string | null
  pulseSeconds: number
  printedPending: boolean
  startPromise: Promise<void> | null
  pulseInFlight: boolean
}

function createRuntime(): TrackerRuntime {
  return {
    activeSeconds: 0,
    tabSeconds: 0,
    maxScrollPercent: 0,
    lastTickAt: 0,
    lastActivityAt: Number.NEGATIVE_INFINITY,
    lastPulseAt: 0,
    nextStartAt: 0,
    counting: false,
    consentGiven: false,
    stopped: false,
    visitId: null,
    secret: null,
    pulseSeconds: QUOTE_VIEW_PULSE_S,
    printedPending: false,
    startPromise: null,
    pulseInFlight: false,
  }
}

function readClock(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible'
}

function isWebdriver(): boolean {
  return typeof navigator !== 'undefined' && navigator.webdriver === true
}

function readScrollPercent(): number | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null
  const root = document.documentElement
  const scrollHeight = Math.max(root?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0)
  if (!scrollHeight) return null
  const viewportBottom = (window.scrollY || root?.scrollTop || 0) + (window.innerHeight || root?.clientHeight || 0)
  return Math.min(100, Math.max(0, Math.floor((viewportBottom / scrollHeight) * 100)))
}

async function postTracking<TResult>(
  url: string,
  body: Record<string, unknown>,
  keepalive = false,
): Promise<ApiCallResult<TResult> | null> {
  try {
    return await apiCall<TResult>(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      referrerPolicy: 'no-referrer',
      keepalive,
    })
  } catch {
    return null
  }
}

export function useQuoteViewTracker(options: QuoteViewTrackerOptions): QuoteViewTrackerApi {
  const enabled = options.enabled !== false
  const optionsRef = React.useRef(options)
  optionsRef.current = options
  const runtimeRef = React.useRef<TrackerRuntime>(createRuntime())

  const [viewTracking, setViewTracking] = React.useState<QuoteViewTrackingBlock | null>(options.viewTracking ?? null)
  const [decision, setDecision] = React.useState<QuoteViewTrackerDecision>('none')
  const [linkInvalid, setLinkInvalid] = React.useState(false)
  const [choiceNotSaved, setChoiceNotSaved] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [hasVisit, setHasVisit] = React.useState(false)

  React.useEffect(() => {
    setViewTracking(options.viewTracking ?? null)
  }, [options.viewTracking])

  const measureScroll = React.useCallback(() => {
    const runtime = runtimeRef.current
    if (!runtime.counting) return
    const percent = readScrollPercent()
    if (percent !== null && percent > runtime.maxScrollPercent) runtime.maxScrollPercent = percent
  }, [])

  const beginCounting = React.useCallback((resetScroll: boolean) => {
    const runtime = runtimeRef.current
    const current = readClock()
    runtime.activeSeconds = 0
    runtime.tabSeconds = 0
    runtime.lastTickAt = current
    if (isPageVisible()) runtime.lastActivityAt = current
    runtime.counting = true
    runtime.stopped = false
    if (resetScroll) {
      runtime.maxScrollPercent = 0
      runtime.printedPending = false
    } else {
      measureScroll()
    }
  }, [measureScroll])

  const stopTracking = React.useCallback(() => {
    const runtime = runtimeRef.current
    runtime.stopped = true
    runtime.counting = false
  }, [])

  const clearVisit = React.useCallback(() => {
    const runtime = runtimeRef.current
    runtime.visitId = null
    runtime.secret = null
    setHasVisit(false)
  }, [])

  const applyRefetch = React.useCallback((result: QuoteViewTrackingRefetchResult) => {
    if (result.status === 'invalid') {
      stopTracking()
      setLinkInvalid(true)
      return
    }
    if (result.status !== 'ok') return
    setViewTracking(result.viewTracking)
    if (result.viewTracking.objected) setDecision('objected')
  }, [stopTracking])

  const refetch = React.useCallback(async (): Promise<QuoteViewTrackingRefetchResult> => {
    try {
      return await optionsRef.current.refetchViewTracking()
    } catch {
      return { status: 'error' }
    }
  }, [])

  const handleRejectedPulse = React.useCallback(async (rejectedVisitId: string) => {
    const runtime = runtimeRef.current
    if (runtime.visitId !== rejectedVisitId) return
    clearVisit()
    runtime.counting = false
    runtime.activeSeconds = 0
    runtime.tabSeconds = 0
    runtime.maxScrollPercent = 0
    const result = await refetch()
    if (result.status === 'invalid') {
      applyRefetch(result)
      return
    }
    if (result.status === 'ok') {
      const block = result.viewTracking
      if (block.mode === 'off' || block.objected) {
        stopTracking()
        applyRefetch(result)
        return
      }
      if (block.mode === 'consent' && !runtime.consentGiven) {
        runtime.printedPending = false
        setDecision('none')
        setViewTracking(block)
        return
      }
      beginCounting(false)
      setViewTracking(block)
      return
    }
    beginCounting(false)
  }, [applyRefetch, beginCounting, clearVisit, refetch, stopTracking])

  const sendPulse = React.useCallback(async (final: boolean) => {
    const runtime = runtimeRef.current
    const visitId = runtime.visitId
    const secret = runtime.secret
    if (!visitId || !secret) return
    const printed = runtime.printedPending
    const body: Record<string, unknown> = {
      secret,
      activeSeconds: Math.floor(runtime.activeSeconds),
      tabSeconds: Math.floor(runtime.tabSeconds),
      maxScrollPercent: runtime.maxScrollPercent,
    }
    if (printed) body.printed = true
    runtime.lastPulseAt = readClock()
    if (!final) runtime.pulseInFlight = true
    const baseUrl = optionsRef.current.pulseBaseUrl ?? QUOTE_VIEW_DEFAULT_PULSE_BASE_URL
    const response = await postTracking<PulseResponse>(`${baseUrl}/${encodeURIComponent(visitId)}/pulse`, body, final)
    if (!final) runtime.pulseInFlight = false
    if (!response || response.status !== 200) return
    if (response.result?.accepted === true) {
      if (printed && runtime.visitId === visitId) runtime.printedPending = false
      return
    }
    if (response.result?.accepted === false) await handleRejectedPulse(visitId)
  }, [handleRejectedPulse])

  const sendStart = React.useCallback(async () => {
    const runtime = runtimeRef.current
    const current = optionsRef.current
    const body: Record<string, unknown> = {
      ...(current.startBody ?? {}),
      activeSeconds: Math.floor(runtime.activeSeconds),
      tabSeconds: Math.floor(runtime.tabSeconds),
      maxScrollPercent: runtime.maxScrollPercent,
    }
    if (runtime.consentGiven) body.consent = true
    const printed = runtime.printedPending
    if (printed) body.printed = true
    const response = await postTracking<StartResponse>(current.startUrl, body)
    const status = response?.status ?? 0
    if (status === 201) {
      const viewId = response?.result?.viewId
      const secret = response?.result?.secret
      if (typeof viewId !== 'string' || typeof secret !== 'string') {
        stopTracking()
        return
      }
      runtime.visitId = viewId
      runtime.secret = secret
      const pulseSeconds = response?.result?.pulseSeconds
      runtime.pulseSeconds = typeof pulseSeconds === 'number' && pulseSeconds > 0 ? pulseSeconds : QUOTE_VIEW_PULSE_S
      runtime.lastPulseAt = readClock()
      if (printed) runtime.printedPending = false
      setHasVisit(true)
      return
    }
    if (runtime.stopped) return
    if (status === 204) {
      stopTracking()
      applyRefetch(await refetch())
      return
    }
    if (status === 404) {
      stopTracking()
      setLinkInvalid(true)
      return
    }
    if (status === 429 || status === 0) {
      runtime.nextStartAt = readClock() + QUOTE_VIEW_PULSE_S * 1000
      return
    }
    stopTracking()
  }, [applyRefetch, refetch, stopTracking])

  const creditElapsed = React.useCallback((current: number) => {
    const runtime = runtimeRef.current
    const deltaSeconds = Math.min(Math.max(0, (current - runtime.lastTickAt) / 1000), QUOTE_VIEW_MAX_TICK_DELTA_S)
    runtime.lastTickAt = current
    runtime.tabSeconds += deltaSeconds
    if (current - runtime.lastActivityAt <= QUOTE_VIEW_IDLE_AFTER_S * 1000) runtime.activeSeconds += deltaSeconds
  }, [])

  const tick = React.useCallback(() => {
    const runtime = runtimeRef.current
    const current = readClock()
    if (!runtime.counting || runtime.stopped || !isPageVisible()) {
      runtime.lastTickAt = current
      return
    }
    creditElapsed(current)
    if (!runtime.visitId) {
      if (
        !runtime.startPromise &&
        runtime.activeSeconds >= QUOTE_VIEW_READ_THRESHOLD_S &&
        current >= runtime.nextStartAt &&
        !isWebdriver()
      ) {
        runtime.startPromise = sendStart().finally(() => {
          runtime.startPromise = null
        })
      }
      return
    }
    if (runtime.pulseInFlight) return
    const isActive = current - runtime.lastActivityAt <= QUOTE_VIEW_IDLE_AFTER_S * 1000
    const intervalSeconds = isActive ? runtime.pulseSeconds : QUOTE_VIEW_IDLE_PULSE_S
    if (current - runtime.lastPulseAt >= intervalSeconds * 1000) void sendPulse(false)
  }, [creditElapsed, sendPulse, sendStart])

  const sendFinalPulse = React.useCallback(() => {
    const runtime = runtimeRef.current
    if (runtime.stopped || !runtime.counting || !runtime.visitId) return
    void sendPulse(true)
  }, [sendPulse])

  const handlePrint = React.useCallback(() => {
    const runtime = runtimeRef.current
    if (!runtime.counting || runtime.stopped) return
    runtime.printedPending = true
    if (runtime.visitId) void sendPulse(false)
  }, [sendPulse])

  const mode = viewTracking?.mode ?? 'off'
  const objected = viewTracking?.objected ?? false

  React.useEffect(() => {
    const runtime = runtimeRef.current
    if (!enabled || mode === 'off' || objected) {
      runtime.counting = false
      return
    }
    if (mode === 'notice' && !runtime.counting && !runtime.stopped && !runtime.visitId) {
      beginCounting(false)
      return
    }
    if (mode === 'consent' && !runtime.consentGiven) runtime.counting = false
  }, [beginCounting, enabled, mode, objected])

  React.useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof document === 'undefined') return
    const runtime = runtimeRef.current
    const markActivity = () => {
      runtime.lastActivityAt = readClock()
    }
    const handleScroll = () => {
      markActivity()
      measureScroll()
    }
    const handleVisibility = () => {
      const current = readClock()
      if (document.visibilityState === 'visible') {
        runtime.lastActivityAt = current
        runtime.lastTickAt = current
        return
      }
      if (runtime.counting && !runtime.stopped) creditElapsed(current)
      sendFinalPulse()
    }
    const handlePageHide = () => {
      if (runtime.counting && !runtime.stopped && isPageVisible()) creditElapsed(readClock())
      sendFinalPulse()
    }
    ACTIVITY_EVENTS.forEach((eventName) => {
      const target: Window | Document = eventName === 'scroll' ? window : document
      target.addEventListener(eventName, eventName === 'scroll' ? handleScroll : markActivity, { passive: true })
    })
    window.addEventListener('focus', markActivity)
    window.addEventListener('pagehide', handlePageHide)
    window.addEventListener('beforeprint', handlePrint)
    document.addEventListener('visibilitychange', handleVisibility)
    const intervalId = window.setInterval(tick, QUOTE_VIEW_TICK_MS)
    return () => {
      ACTIVITY_EVENTS.forEach((eventName) => {
        const target: Window | Document = eventName === 'scroll' ? window : document
        target.removeEventListener(eventName, eventName === 'scroll' ? handleScroll : markActivity)
      })
      window.removeEventListener('focus', markActivity)
      window.removeEventListener('pagehide', handlePageHide)
      window.removeEventListener('beforeprint', handlePrint)
      document.removeEventListener('visibilitychange', handleVisibility)
      window.clearInterval(intervalId)
    }
  }, [creditElapsed, enabled, handlePrint, measureScroll, sendFinalPulse, tick])

  const allow = React.useCallback(() => {
    const runtime = runtimeRef.current
    if (!viewTracking || viewTracking.mode !== 'consent' || viewTracking.objected || runtime.stopped) return
    runtime.consentGiven = true
    beginCounting(true)
    setChoiceNotSaved(false)
    setDecision('allowed')
  }, [beginCounting, viewTracking])

  const decline = React.useCallback(() => {
    const runtime = runtimeRef.current
    runtime.counting = false
    runtime.printedPending = false
    setDecision('declined')
  }, [])

  const acknowledge = React.useCallback(() => {
    setDecision('acknowledged')
  }, [])

  const object = React.useCallback(async (): Promise<boolean> => {
    const runtime = runtimeRef.current
    const current = optionsRef.current
    setBusy(true)
    setChoiceNotSaved(false)
    stopTracking()
    try {
      if (runtime.startPromise) await runtime.startPromise
      const visitId = runtime.visitId
      const secret = runtime.secret
      const baseUrl = current.pulseBaseUrl ?? QUOTE_VIEW_DEFAULT_PULSE_BASE_URL
      const response = visitId && secret
        ? await postTracking<null>(`${baseUrl}/${encodeURIComponent(visitId)}/discard`, { secret })
        : await postTracking<null>(current.objectionUrl, current.objectionBody ?? {})
      const status = response?.status ?? 0
      if (status === 204 || status === 200) {
        clearVisit()
        setDecision('objected')
        setViewTracking((previous) => (previous ? { ...previous, objected: true } : previous))
        return true
      }
      if (status === 404 && !visitId) {
        setLinkInvalid(true)
        return false
      }
      setChoiceNotSaved(true)
      return false
    } finally {
      setBusy(false)
    }
  }, [clearVisit, stopTracking])

  return {
    viewTracking,
    decision,
    linkInvalid,
    choiceNotSaved,
    busy,
    hasVisit,
    allow,
    decline,
    acknowledge,
    object,
  }
}

export default useQuoteViewTracker
