import { createLogger } from '../logger'
import { reportTelemetryError } from '../telemetry/runtime'

export type DeferredShutdownHook = () => Promise<void> | void

export type DeferredShutdownHookOptions = {
  /**
   * Maximum time in milliseconds to wait for this hook before abandoning it
   * during shutdown. When omitted, the hook is awaited without a timeout.
   */
  deadlineMs?: number
}

const DEFERRED_SHUTDOWN_KEY = '__openMercatoDeferredShutdown__'

type SignalHandlers = {
  sigterm: () => void
  sigint: () => void
}

type DeferredShutdownEntry = {
  hook: DeferredShutdownHook
  deadlineMs?: number
}

type DeferredShutdownState = {
  deferred: boolean
  hooks: Map<string, DeferredShutdownEntry>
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

function isThenable(value: unknown): value is PromiseLike<void> {
  return (
    value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as PromiseLike<void>).then === 'function'
  )
}

type DrainHooksOptions = {
  /**
   * Unref per-hook deadline timers for fire-and-forget signal drains so they
   * do not pin an otherwise empty event loop. Explicit awaited drains
   * (`runDeferredShutdownHooks`) keep deadline timers referenced until the
   * hook settles or times out so Node cannot exit early (status 0) before the
   * caller's post-drain continuation (telemetry flush, `process.exit(code)`).
   */
  unrefDeadlineTimer?: boolean
}

async function drainHooks(
  state: DeferredShutdownState,
  options: DrainHooksOptions = {},
): Promise<void> {
  if (state.hooks.size === 0) return
  const entries = [...state.hooks.entries()]
  state.hooks.clear()
  const tasks = entries.map(([id, entry]) => {
    let result: Promise<void> | void
    try {
      result = entry.hook()
    } catch (error: unknown) {
      logger.error('Deferred shutdown hook threw', { hookId: id, err: error })
      reportTelemetryError(error, {
        module: 'runtime',
        code: 'runtime.deferred_shutdown_failed',
        attributes: { hookId: id },
      })
      return Promise.resolve()
    }

    if (!isThenable(result)) {
      return Promise.resolve()
    }

    if (entry.deadlineMs === undefined) {
      return Promise.resolve(result).catch((error: unknown) => {
        logger.error('Deferred shutdown hook failed', { hookId: id, err: error })
        reportTelemetryError(error, {
          module: 'runtime',
          code: 'runtime.deferred_shutdown_failed',
          attributes: { hookId: id },
        })
      })
    }

    const deadlineMs = entry.deadlineMs
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false

    const hookTask = Promise.resolve(result).catch((error: unknown) => {
      if (timedOut) {
        logger.warn('Abandoned deferred shutdown hook rejected after timeout', {
          hookId: id,
          deadlineMs,
          err: error,
        })
        return
      }
      logger.error('Deferred shutdown hook failed', { hookId: id, err: error })
      reportTelemetryError(error, {
        module: 'runtime',
        code: 'runtime.deferred_shutdown_failed',
        attributes: { hookId: id },
      })
    })

    const timeoutTask = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        logger.warn('Deferred shutdown hook timed out', { hookId: id, deadlineMs })
        reportTelemetryError(
          new Error(`Deferred shutdown hook "${id}" timed out after ${deadlineMs}ms`),
          {
            module: 'runtime',
            code: 'runtime.deferred_shutdown_timeout',
            attributes: { hookId: id, deadlineMs },
          },
        )
        resolve()
      }, deadlineMs)
      if (options.unrefDeadlineTimer) {
        timer.unref?.()
      }
    })

    return Promise.race([hookTask, timeoutTask]).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    })
  })
  await Promise.allSettled(tasks)
}

function ensureImmediateSignalHandlers(state: DeferredShutdownState): void {
  if (state.signalHandlers) return
  const onSignal = () => {
    detachImmediateSignalHandlers(state)
    void drainHooks(state, { unrefDeadlineTimer: true })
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
  options?: DeferredShutdownHookOptions,
): () => void {
  const state = getState()
  const deadlineMs =
    typeof options?.deadlineMs === 'number' && Number.isFinite(options.deadlineMs)
      ? Math.max(0, options.deadlineMs)
      : undefined
  const entry: DeferredShutdownEntry = { hook, deadlineMs }
  state.hooks.set(id, entry)
  if (!state.deferred) {
    ensureImmediateSignalHandlers(state)
  }
  return () => {
    if (state.hooks.get(id) === entry) {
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
  await drainHooks(state, { unrefDeadlineTimer: false })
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
