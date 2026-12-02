"use client"

import * as React from 'react'
import type {
  QuoteViewTrackerApi,
  QuoteViewTrackerDecision,
  QuoteViewTrackerOptions,
  QuoteViewTrackingBlock,
  QuoteViewTrackingRefetchResult,
} from './types'
import {
  QUOTE_VIEW_DEFAULT_PULSE_BASE_URL,
  advanceTick,
  attachTrackerListeners,
  beginCounting,
  createRuntime,
  creditVisibleElapsed,
  isTrackingLive,
  readClock,
  readCounters,
  resetRuntimeCounters,
  resolvePulseSeconds,
  scheduleStartRetry,
  stopRuntime,
  type TrackerRuntime,
} from './quoteViewTrackerRuntime'
import {
  refetchQuoteViewTracking,
  requestQuoteViewPulse,
  requestQuoteViewStart,
  submitQuoteViewObjection,
} from './quoteViewTrackerRequests'

export {
  QUOTE_VIEW_TICK_MS,
  QUOTE_VIEW_MAX_TICK_DELTA_S,
  QUOTE_VIEW_IDLE_AFTER_S,
  QUOTE_VIEW_READ_THRESHOLD_S,
  QUOTE_VIEW_PULSE_S,
  QUOTE_VIEW_IDLE_PULSE_S,
  QUOTE_VIEW_DEFAULT_PULSE_BASE_URL,
} from './quoteViewTrackerRuntime'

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

  const clearVisit = React.useCallback(() => {
    const runtime = runtimeRef.current
    runtime.visitId = null
    runtime.secret = null
    setHasVisit(false)
  }, [])

  const applyRefetch = React.useCallback((result: QuoteViewTrackingRefetchResult) => {
    if (result.status === 'invalid') {
      stopRuntime(runtimeRef.current)
      setLinkInvalid(true)
      return
    }
    if (result.status !== 'ok') return
    setViewTracking(result.viewTracking)
    if (result.viewTracking.objected) setDecision('objected')
  }, [])

  const refetch = React.useCallback(
    () => refetchQuoteViewTracking(() => optionsRef.current.refetchViewTracking()),
    [],
  )

  const handleRejectedPulse = React.useCallback(async (rejectedVisitId: string) => {
    const runtime = runtimeRef.current
    if (runtime.stopped || runtime.visitId !== rejectedVisitId) return
    clearVisit()
    resetRuntimeCounters(runtime)
    const result = await refetch()
    if (runtime.stopped) return
    if (result.status === 'invalid') {
      applyRefetch(result)
      return
    }
    if (result.status === 'ok') {
      const block = result.viewTracking
      if (block.mode === 'off' || block.objected) {
        stopRuntime(runtime)
        applyRefetch(result)
        return
      }
      if (block.mode === 'consent' && !runtime.consentGiven) {
        runtime.printedPending = false
        setDecision('none')
        setViewTracking(block)
        return
      }
      beginCounting(runtime, false)
      setViewTracking(block)
      return
    }
    beginCounting(runtime, false)
  }, [applyRefetch, clearVisit, refetch])

  const sendPulse = React.useCallback(async (final: boolean) => {
    const runtime = runtimeRef.current
    const visitId = runtime.visitId
    const secret = runtime.secret
    if (!visitId || !secret) return
    const printed = runtime.printedPending
    const body: Record<string, unknown> = { secret, ...readCounters(runtime) }
    if (printed) body.printed = true
    runtime.lastPulseAt = readClock()
    if (!final) runtime.pulseInFlight = true
    const baseUrl = optionsRef.current.pulseBaseUrl ?? QUOTE_VIEW_DEFAULT_PULSE_BASE_URL
    const outcome = await requestQuoteViewPulse(baseUrl, visitId, body, final)
    if (!final) runtime.pulseInFlight = false
    if (outcome === 'accepted') {
      if (printed && runtime.visitId === visitId) runtime.printedPending = false
      return
    }
    if (outcome === 'rejected') await handleRejectedPulse(visitId)
  }, [handleRejectedPulse])

  const sendStart = React.useCallback(async () => {
    const runtime = runtimeRef.current
    const current = optionsRef.current
    const body: Record<string, unknown> = { ...(current.startBody ?? {}), ...readCounters(runtime) }
    if (runtime.consentGiven) body.consent = true
    const printed = runtime.printedPending
    if (printed) body.printed = true
    const outcome = await requestQuoteViewStart(current.startUrl, body)
    if (outcome.kind === 'started') {
      runtime.visitId = outcome.viewId
      runtime.secret = outcome.secret
      runtime.pulseSeconds = resolvePulseSeconds(outcome.pulseSeconds)
      runtime.lastPulseAt = readClock()
      if (printed) runtime.printedPending = false
      setHasVisit(true)
      return
    }
    if (outcome.kind === 'malformed') {
      stopRuntime(runtime)
      return
    }
    if (runtime.stopped) return
    if (outcome.kind === 'not_tracked') {
      stopRuntime(runtime)
      applyRefetch(await refetch())
      return
    }
    if (outcome.kind === 'invalid_link') {
      stopRuntime(runtime)
      setLinkInvalid(true)
      return
    }
    if (outcome.kind === 'retry_later') {
      scheduleStartRetry(runtime)
      return
    }
    stopRuntime(runtime)
  }, [applyRefetch, refetch])

  const tick = React.useCallback(() => {
    const runtime = runtimeRef.current
    const action = advanceTick(runtime, readClock())
    if (action === 'start') {
      runtime.startPromise = sendStart().finally(() => {
        runtime.startPromise = null
      })
      return
    }
    if (action === 'pulse') void sendPulse(false)
  }, [sendPulse, sendStart])

  const sendFinalPulse = React.useCallback(() => {
    const runtime = runtimeRef.current
    if (!isTrackingLive(runtime) || !runtime.visitId) return
    void sendPulse(true)
  }, [sendPulse])

  const handlePrint = React.useCallback(() => {
    const runtime = runtimeRef.current
    if (!isTrackingLive(runtime)) return
    runtime.printedPending = true
    if (runtime.visitId && !runtime.pulseInFlight) void sendPulse(false)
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
      beginCounting(runtime, false)
      return
    }
    if (mode === 'consent' && !runtime.consentGiven) runtime.counting = false
  }, [enabled, mode, objected])

  React.useEffect(() => {
    if (!enabled || mode === 'off' || objected) return
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const runtime = runtimeRef.current
    const detach = attachTrackerListeners(runtime, { onTick: tick, onPrint: handlePrint, onFinalPulse: sendFinalPulse })
    return () => {
      detach()
      creditVisibleElapsed(runtime)
      sendFinalPulse()
    }
  }, [enabled, mode, objected, handlePrint, sendFinalPulse, tick])

  const allow = React.useCallback(() => {
    const runtime = runtimeRef.current
    if (!viewTracking || viewTracking.mode !== 'consent' || viewTracking.objected || runtime.stopped) return
    runtime.consentGiven = true
    beginCounting(runtime, true)
    setChoiceNotSaved(false)
    setDecision('allowed')
  }, [viewTracking])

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
    stopRuntime(runtime)
    try {
      if (runtime.startPromise) await runtime.startPromise
      const { status, viaObjectionRoute } = await submitQuoteViewObjection({
        baseUrl: current.pulseBaseUrl ?? QUOTE_VIEW_DEFAULT_PULSE_BASE_URL,
        visitId: runtime.visitId,
        secret: runtime.secret,
        objectionUrl: current.objectionUrl,
        objectionBody: current.objectionBody ?? {},
      })
      if (status === 204 || status === 200) {
        clearVisit()
        setDecision('objected')
        setViewTracking((previous) => (previous ? { ...previous, objected: true } : previous))
        return true
      }
      if (status === 404 && viaObjectionRoute) {
        setLinkInvalid(true)
        return false
      }
      setChoiceNotSaved(true)
      return false
    } finally {
      setBusy(false)
    }
  }, [clearVisit])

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
