/**
 * Registration seam for an in-process HTTP request observer (perf/apm-variants
 * branch). The API dispatcher calls `startObservedRequest()` when it begins and
 * `finishObservedRequest()` on every exit path. With nothing registered the
 * start call returns `null` without allocating, and the dispatcher skips the
 * observed path entirely. Independent of the telemetry runtime, so it works
 * with `TELEMETRY_BACKEND` off. State lives on `globalThis` so every server
 * chunk shares one registration.
 */
export type ObservedRequest = {
  finish(method: string, route: string, status: number, tenantId?: string | null): void
}

export type RequestObserver = {
  startRequest(): ObservedRequest | null
}

type RequestObserverState = {
  observer: RequestObserver | null
  observerErrors: number
}

const STATE_KEY = Symbol.for('open-mercato.observability.requestObserver')

type GlobalWithRequestObserver = typeof globalThis & {
  [STATE_KEY]?: RequestObserverState
}

function readState(): RequestObserverState | undefined {
  return (globalThis as GlobalWithRequestObserver)[STATE_KEY]
}

function ensureState(): RequestObserverState {
  const scope = globalThis as GlobalWithRequestObserver
  scope[STATE_KEY] ??= { observer: null, observerErrors: 0 }
  return scope[STATE_KEY]
}

export function registerRequestObserver(observer: RequestObserver): () => void {
  const state = ensureState()
  state.observer = observer
  return () => {
    if (state.observer === observer) state.observer = null
  }
}

export function hasRequestObserver(): boolean {
  return Boolean(readState()?.observer)
}

export function readRequestObserverErrorCount(): number {
  return readState()?.observerErrors ?? 0
}

export function startObservedRequest(): ObservedRequest | null {
  const state = readState()
  const observer = state?.observer
  if (!state || !observer) return null
  try {
    return observer.startRequest()
  } catch {
    state.observerErrors += 1
    return null
  }
}

export function finishObservedRequest(
  request: ObservedRequest | null,
  method: string,
  route: string,
  status: number,
  tenantId: string | null = null,
): void {
  if (!request) return
  try {
    request.finish(method, route, status, tenantId)
  } catch {
    const state = ensureState()
    state.observerErrors += 1
  }
}
