export const QUOTE_VIEW_TICK_MS = 1000
export const QUOTE_VIEW_MAX_TICK_DELTA_S = 2
export const QUOTE_VIEW_IDLE_AFTER_S = 30
export const QUOTE_VIEW_READ_THRESHOLD_S = 3
export const QUOTE_VIEW_PULSE_S = 10
export const QUOTE_VIEW_IDLE_PULSE_S = 60
export const QUOTE_VIEW_DEFAULT_PULSE_BASE_URL = '/api/sales/quote-views'

export const QUOTE_VIEW_ACTIVITY_EVENTS = ['scroll', 'wheel', 'keydown', 'pointerdown', 'pointermove', 'touchstart'] as const

export type TrackerRuntime = {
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

export type TrackerCounters = {
  activeSeconds: number
  tabSeconds: number
  maxScrollPercent: number
}

export type TrackerTickAction = 'none' | 'start' | 'pulse'

export function createRuntime(): TrackerRuntime {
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

export function readClock(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

export function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible'
}

export function isWebdriver(): boolean {
  return typeof navigator !== 'undefined' && navigator.webdriver === true
}

export function readScrollPercent(): number | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null
  const root = document.documentElement
  const scrollHeight = Math.max(root?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0)
  if (!scrollHeight) return null
  const viewportBottom = (window.scrollY || root?.scrollTop || 0) + (window.innerHeight || root?.clientHeight || 0)
  return Math.min(100, Math.max(0, Math.floor((viewportBottom / scrollHeight) * 100)))
}

export function measureScroll(runtime: TrackerRuntime): void {
  if (!runtime.counting) return
  const percent = readScrollPercent()
  if (percent !== null && percent > runtime.maxScrollPercent) runtime.maxScrollPercent = percent
}

export function beginCounting(runtime: TrackerRuntime, resetScroll: boolean): void {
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
  }
  measureScroll(runtime)
}

export function stopRuntime(runtime: TrackerRuntime): void {
  runtime.stopped = true
  runtime.counting = false
}

export function resetRuntimeCounters(runtime: TrackerRuntime): void {
  runtime.counting = false
  runtime.activeSeconds = 0
  runtime.tabSeconds = 0
  runtime.maxScrollPercent = 0
}

export function markActivity(runtime: TrackerRuntime): void {
  runtime.lastActivityAt = readClock()
}

export function isTrackingLive(runtime: TrackerRuntime): boolean {
  return runtime.counting && !runtime.stopped
}

export function creditElapsed(runtime: TrackerRuntime, current: number): void {
  const deltaSeconds = Math.min(Math.max(0, (current - runtime.lastTickAt) / 1000), QUOTE_VIEW_MAX_TICK_DELTA_S)
  runtime.lastTickAt = current
  runtime.tabSeconds += deltaSeconds
  if (current - runtime.lastActivityAt <= QUOTE_VIEW_IDLE_AFTER_S * 1000) runtime.activeSeconds += deltaSeconds
}

export function creditVisibleElapsed(runtime: TrackerRuntime): void {
  if (isTrackingLive(runtime) && isPageVisible()) creditElapsed(runtime, readClock())
}

export function advanceTick(runtime: TrackerRuntime, current: number): TrackerTickAction {
  if (!isTrackingLive(runtime) || !isPageVisible()) {
    runtime.lastTickAt = current
    return 'none'
  }
  creditElapsed(runtime, current)
  if (!runtime.visitId) {
    const shouldStart =
      !runtime.startPromise &&
      runtime.activeSeconds >= QUOTE_VIEW_READ_THRESHOLD_S &&
      current >= runtime.nextStartAt &&
      !isWebdriver()
    return shouldStart ? 'start' : 'none'
  }
  if (runtime.pulseInFlight) return 'none'
  const isActive = current - runtime.lastActivityAt <= QUOTE_VIEW_IDLE_AFTER_S * 1000
  const intervalSeconds = isActive ? runtime.pulseSeconds : QUOTE_VIEW_IDLE_PULSE_S
  return current - runtime.lastPulseAt >= intervalSeconds * 1000 ? 'pulse' : 'none'
}

export async function runPulseRequest<TResult>(
  runtime: TrackerRuntime,
  final: boolean,
  request: () => Promise<TResult>,
): Promise<TResult> {
  if (final) return request()
  runtime.pulseInFlight = true
  try {
    return await request()
  } finally {
    runtime.pulseInFlight = false
  }
}

export function readCounters(runtime: TrackerRuntime): TrackerCounters {
  return {
    activeSeconds: Math.floor(runtime.activeSeconds),
    tabSeconds: Math.floor(runtime.tabSeconds),
    maxScrollPercent: runtime.maxScrollPercent,
  }
}

export function scheduleStartRetry(runtime: TrackerRuntime): void {
  runtime.nextStartAt = readClock() + QUOTE_VIEW_PULSE_S * 1000
}

export function resolvePulseSeconds(value: unknown): number {
  return typeof value === 'number' && value > 0 ? value : QUOTE_VIEW_PULSE_S
}

export type TrackerListenerHandlers = {
  onTick: () => void
  onPrint: () => void
  onFinalPulse: () => void
}

type ActivityEventName = (typeof QUOTE_VIEW_ACTIVITY_EVENTS)[number]

export function attachTrackerListeners(runtime: TrackerRuntime, handlers: TrackerListenerHandlers): () => void {
  const handleActivity = () => markActivity(runtime)
  const handleScroll = () => {
    markActivity(runtime)
    measureScroll(runtime)
  }
  const handleVisibility = () => {
    const current = readClock()
    if (document.visibilityState === 'visible') {
      runtime.lastActivityAt = current
      runtime.lastTickAt = current
      return
    }
    if (isTrackingLive(runtime)) creditElapsed(runtime, current)
    handlers.onFinalPulse()
  }
  const handlePageHide = () => {
    creditVisibleElapsed(runtime)
    handlers.onFinalPulse()
  }
  const listenerFor = (eventName: ActivityEventName) => (eventName === 'scroll' ? handleScroll : handleActivity)
  const targetFor = (eventName: ActivityEventName): Window | Document => (eventName === 'scroll' ? window : document)
  QUOTE_VIEW_ACTIVITY_EVENTS.forEach((eventName) => {
    targetFor(eventName).addEventListener(eventName, listenerFor(eventName), { passive: true })
  })
  window.addEventListener('focus', handleActivity)
  window.addEventListener('pagehide', handlePageHide)
  window.addEventListener('beforeprint', handlers.onPrint)
  document.addEventListener('visibilitychange', handleVisibility)
  const intervalId = window.setInterval(handlers.onTick, QUOTE_VIEW_TICK_MS)
  return () => {
    QUOTE_VIEW_ACTIVITY_EVENTS.forEach((eventName) => {
      targetFor(eventName).removeEventListener(eventName, listenerFor(eventName))
    })
    window.removeEventListener('focus', handleActivity)
    window.removeEventListener('pagehide', handlePageHide)
    window.removeEventListener('beforeprint', handlers.onPrint)
    document.removeEventListener('visibilitychange', handleVisibility)
    window.clearInterval(intervalId)
  }
}
