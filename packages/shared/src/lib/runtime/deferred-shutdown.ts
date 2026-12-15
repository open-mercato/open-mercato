import { createLogger } from '../logger'
import { reportTelemetryError } from '../telemetry/runtime'

export type DeferredShutdownHook = () => Promise<void> | void

const DEFERRED_SHUTDOWN_KEY = '__openMercatoDeferredShutdown__'

type SignalHandlers = {
  sigterm: () => void
  sigint: () => void
}

type DeferredShutdownState = {
  deferred: boolean
  hooks: Map<string, DeferredShutdownHook>
  signalHandlers: SignalHandlers | null
}

type DeferredShutdownGlobalScope = typeof globalThis & {
  [DEFERRED_SHUTDOWN_KEY]?: DeferredShutdownState
}

const logger = createLogger('runtime').child({ component: 'deferred-shutdown' })

function getState(): DeferredShutdownState {
  const scope = globalThis as DeferredShutdownGlobalScope
  if (!scope[DEFERRED_SHUTDOWN_KEY]) {
    scope[DEFERRED_SHUTDOWN_KEY] = {
      deferred: false,
      hooks: new Map(),
      signalHandlers: null,
    }
  }
  return scope[DEFERRED_SHUTDOWN_KEY]!
}

function detachImmediateSignalHandlers(state: DeferredShutdownState): void {
  if (!state.signalHandlers) return
  process.off('SIGTERM', state.signalHandlers.sigterm)
  process.off('SIGINT', state.signalHandlers.sigint)
  state.signalHandlers = null
}

async function drainHooks(state: DeferredShutdownState): Promise<void> {
  if (state.hooks.size === 0) return
  const entries = [...state.hooks.entries()]
  state.hooks.clear()
  const tasks = entries.map(([id, hook]) => {
    try {
      return Promise.resolve(hook()).catch((error: unknown) => {
        logger.error('Deferred shutdown hook failed', { hookId: id, err: error })
        reportTelemetryError(error, {
          module: 'runtime',
          code: 'runtime.deferred_shutdown_failed',
          attributes: { hookId: id },
        })
      })
    } catch (error: unknown) {
      logger.error('Deferred shutdown hook threw', { hookId: id, err: error })
      reportTelemetryError(error, {
        module: 'runtime',
        code: 'runtime.deferred_shutdown_failed',
        attributes: { hookId: id },
      })
      return Promise.resolve()
    }
  })
  await Promise.allSettled(tasks)
}

function ensureImmediateSignalHandlers(state: DeferredShutdownState): void {
  if (state.signalHandlers) return
  const onSignal = () => {
    detachImmediateSignalHandlers(state)
    void drainHooks(state)
  }
  const sigterm = () => onSignal()
  const sigint = () => onSignal()
  state.signalHandlers = { sigterm, sigint }
  process.once('SIGTERM', sigterm)
  process.once('SIGINT', sigint)
}

/**
 * Registers a process-level resource teardown hook.
 *
 * When a queue worker runner has enabled deferred shutdown (`enableDeferredShutdown`),
 * the hook is held until `runDeferredShutdownHooks()` runs after in-flight jobs drain.
 * Otherwise (web servers and one-shot CLI processes), a single shared `process.once`
 * pair on `SIGTERM`/`SIGINT` runs all registered hooks immediately on signal — keeping
 * `process.listenerCount(signal)` compatible with one-shot CLI signal re-raise logic.
 */
export function registerDeferredShutdownHook(
  id: string,
  hook: DeferredShutdownHook,
): () => void {
  const state = getState()
  state.hooks.set(id, hook)
  if (!state.deferred) {
    ensureImmediateSignalHandlers(state)
  }
  return () => {
    if (state.hooks.get(id) === hook) {
      state.hooks.delete(id)
      if (state.hooks.size === 0) {
        detachImmediateSignalHandlers(state)
      }
    }
  }
}

/**
 * Marks the current process as owning graceful signal shutdown (e.g. a queue worker).
 * Detaches any immediate `process.once` listeners already installed for registered
 * hooks so they wait until `runDeferredShutdownHooks()` is called after job drain.
 */
export function enableDeferredShutdown(): void {
  const state = getState()
  state.deferred = true
  detachImmediateSignalHandlers(state)
}

/**
 * Exits deferred shutdown mode. If any hooks remain registered, re-attaches the
 * immediate `process.once` fallback listeners.
 */
export function disableDeferredShutdown(): void {
  const state = getState()
  state.deferred = false
  if (state.hooks.size > 0) {
    ensureImmediateSignalHandlers(state)
  }
}

export function isDeferredShutdownEnabled(): boolean {
  return getState().deferred
}

/**
 * Runs and clears all registered deferred shutdown hooks. Individual hook failures
 * are logged and reported without preventing remaining hooks from running.
 */
export async function runDeferredShutdownHooks(): Promise<void> {
  const state = getState()
  detachImmediateSignalHandlers(state)
  await drainHooks(state)
}

/** @internal Clears global deferred-shutdown state between unit tests. */
export function resetDeferredShutdownForTests(): void {
  const scope = globalThis as DeferredShutdownGlobalScope
  const state = scope[DEFERRED_SHUTDOWN_KEY]
  if (state) {
    detachImmediateSignalHandlers(state)
    state.hooks.clear()
    state.deferred = false
  }
  delete scope[DEFERRED_SHUTDOWN_KEY]
}
