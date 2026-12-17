import {
  disableDeferredShutdown,
  enableDeferredShutdown,
  isDeferredShutdownEnabled,
  registerDeferredShutdownHook,
  resetDeferredShutdownForTests,
  runDeferredShutdownHooks,
} from '../deferred-shutdown'
import { registerLoggerExtension, resetLoggerExtension, type LoggerExtensionRecord } from '../../logger'
import { registerTelemetryRuntime, resetTelemetryRuntime, type TelemetryRuntime } from '../../telemetry/runtime'

describe('deferred shutdown registry', () => {
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
    resetDeferredShutdownForTests()
    resetLoggerExtension()
    resetTelemetryRuntime()
  })

  it('runs hooks immediately on SIGTERM in non-worker mode and leaves zero signal listeners', async () => {
    const initialSigterm = process.listenerCount('SIGTERM')
    const initialSigint = process.listenerCount('SIGINT')

    const order: string[] = []
    registerDeferredShutdownHook('hook-a', () => { order.push('a') })
    registerDeferredShutdownHook('hook-b', async () => { order.push('b') })

    expect(isDeferredShutdownEnabled()).toBe(false)
    // Shared once-pair: multiple hooks attach only one listener per signal.
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1)
    expect(process.listenerCount('SIGINT')).toBe(initialSigint + 1)

    const listener = process.listeners('SIGTERM')[initialSigterm] as (() => void) | undefined
    // Simulate Node's process.once removal before invocation.
    if (listener) process.off('SIGTERM', listener)
    listener?.()
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(order).toEqual(['a', 'b'])
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)
    expect(process.listenerCount('SIGINT')).toBe(initialSigint)
  })

  it('runs hooks immediately on SIGINT in non-worker mode and detaches SIGTERM', async () => {
    const initialSigterm = process.listenerCount('SIGTERM')
    const initialSigint = process.listenerCount('SIGINT')
    const hook = jest.fn()

    registerDeferredShutdownHook('sigint-hook', hook)
    expect(process.listenerCount('SIGINT')).toBe(initialSigint + 1)

    const listener = process.listeners('SIGINT')[initialSigint] as (() => void) | undefined
    if (listener) process.off('SIGINT', listener)
    listener?.()
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(hook).toHaveBeenCalledTimes(1)
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)
    expect(process.listenerCount('SIGINT')).toBe(initialSigint)
  })

  it('runDeferredShutdownHooks detaches immediate listeners when invoked directly in non-worker mode', async () => {
    const initialSigterm = process.listenerCount('SIGTERM')
    const initialSigint = process.listenerCount('SIGINT')
    const hook = jest.fn(async () => {})

    registerDeferredShutdownHook('direct-drain', hook)
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1)

    await runDeferredShutdownHooks()

    expect(hook).toHaveBeenCalledTimes(1)
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)
    expect(process.listenerCount('SIGINT')).toBe(initialSigint)
  })

  it('defers hooks while enabled and detaches immediate listeners for pre-registered hooks', async () => {
    const initialSigterm = process.listenerCount('SIGTERM')
    const initialSigint = process.listenerCount('SIGINT')

    const earlyHook = jest.fn(async () => {})
    const lateHook = jest.fn(async () => {})

    // Registered before the worker runner starts: attaches immediate listeners first.
    registerDeferredShutdownHook('early', earlyHook)
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1)

    // Worker runner claims graceful shutdown: immediate listeners are detached.
    enableDeferredShutdown()
    expect(isDeferredShutdownEnabled()).toBe(true)
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)
    expect(process.listenerCount('SIGINT')).toBe(initialSigint)

    // Registered after worker runner started: no immediate listeners attached.
    registerDeferredShutdownHook('late', lateHook)
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)
    expect(process.listenerCount('SIGINT')).toBe(initialSigint)

    // Neither hook has run until runDeferredShutdownHooks() is invoked.
    expect(earlyHook).not.toHaveBeenCalled()
    expect(lateHook).not.toHaveBeenCalled()

    await runDeferredShutdownHooks()
    expect(earlyHook).toHaveBeenCalledTimes(1)
    expect(lateHook).toHaveBeenCalledTimes(1)

    // Idempotent: hooks are cleared after running.
    await runDeferredShutdownHooks()
    expect(earlyHook).toHaveBeenCalledTimes(1)
    expect(lateHook).toHaveBeenCalledTimes(1)

    disableDeferredShutdown()
    expect(isDeferredShutdownEnabled()).toBe(false)
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)
  })

  it('re-attaches immediate listeners on disableDeferredShutdown when hooks remain', () => {
    const initialSigterm = process.listenerCount('SIGTERM')
    enableDeferredShutdown()
    registerDeferredShutdownHook('pending', () => {})
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)

    disableDeferredShutdown()
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1)
  })

  it('isolates synchronous throws and async rejections across hooks and reports telemetry errors', async () => {
    const reportError = jest.fn()
    const runtime: TelemetryRuntime = {
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    }
    registerTelemetryRuntime(runtime)
    enableDeferredShutdown()

    const survivor = jest.fn(async () => {})
    registerDeferredShutdownHook('sync-throw', () => { throw new Error('sync boom') })
    registerDeferredShutdownHook('async-reject', async () => { throw new Error('async boom') })
    registerDeferredShutdownHook('survivor', survivor)

    await expect(runDeferredShutdownHooks()).resolves.toBeUndefined()
    expect(survivor).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledTimes(2)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'runtime',
        code: 'runtime.deferred_shutdown_failed',
        attributes: { hookId: 'sync-throw' },
      }),
    )
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'runtime',
        code: 'runtime.deferred_shutdown_failed',
        attributes: { hookId: 'async-reject' },
      }),
    )
  })

  it('unregister only removes its own hook and detaches listeners when empty', async () => {
    const initialSigterm = process.listenerCount('SIGTERM')
    const first = jest.fn()
    const second = jest.fn()
    const other = jest.fn()

    const unregisterFirst = registerDeferredShutdownHook('same-id', first)
    const unregisterSecond = registerDeferredShutdownHook('same-id', second)
    const unregisterOther = registerDeferredShutdownHook('other-id', other)

    // Unregistering the superseded hook must not remove the replacement.
    unregisterFirst()
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1)

    // Unregistering one of two active ids keeps the signal listeners attached for the remaining hook.
    unregisterSecond()
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1)

    // Unregistering the last remaining hook detaches the immediate signal listeners.
    unregisterOther()
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)

    await runDeferredShutdownHooks()
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
    expect(other).not.toHaveBeenCalled()
  })

  it('abandons a hung hook at its deadline, logs one warning, reports one timeout error, and still runs sibling hooks', async () => {
    jest.useFakeTimers()
    const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout')
    const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout')
    const logRecords: LoggerExtensionRecord[] = []
    registerLoggerExtension({ emit: (record) => logRecords.push(record) })

    const reportError = jest.fn()
    const runtime: TelemetryRuntime = {
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    }
    registerTelemetryRuntime(runtime)
    enableDeferredShutdown()

    let rejectHung: ((error: Error) => void) | undefined
    const hungHook = jest.fn(() => new Promise<void>((_resolve, reject) => {
      rejectHung = reject
    }))
    const siblingDone = jest.fn()
    const siblingHook = jest.fn(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
      siblingDone()
    })

    registerDeferredShutdownHook('hung-hook', hungHook, { deadlineMs: 50 })
    registerDeferredShutdownHook('sibling-hook', siblingHook, { deadlineMs: 200 })

    let drained = false
    const drainPromise = runDeferredShutdownHooks().then(() => {
      drained = true
    })

    // Both hung-hook and sibling-hook schedule deadline timers.
    const scheduledTimers = setTimeoutSpy.mock.results
      .map((result) => result.value as ReturnType<typeof setTimeout> | undefined)
      .filter((timer): timer is ReturnType<typeof setTimeout> => timer !== undefined)
    expect(scheduledTimers.length).toBeGreaterThanOrEqual(2)

    await jest.advanceTimersByTimeAsync(10)
    expect(siblingDone).toHaveBeenCalledTimes(1)
    expect(drained).toBe(false)

    await jest.advanceTimersByTimeAsync(40)
    await drainPromise
    expect(drained).toBe(true)

    expect(clearTimeoutSpy).toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)

    const timeoutWarnings = logRecords.filter(
      (record) => record.level === 'warn' && record.fields?.hookId === 'hung-hook',
    )
    expect(timeoutWarnings).toHaveLength(1)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'runtime',
        code: 'runtime.deferred_shutdown_timeout',
        attributes: { hookId: 'hung-hook', deadlineMs: 50 },
      }),
    )

    // A late rejection from the abandoned hook must not cause an unhandled rejection
    // or emit a second telemetry error.
    rejectHung?.(new Error('late network reset'))
    await Promise.resolve()
    await Promise.resolve()
    expect(reportError).toHaveBeenCalledTimes(1)
  })

  it('keeps the deadline timer referenced during explicit drain and clears it when a bounded hook settles before its deadline', async () => {
    jest.useFakeTimers()
    const realSetTimeout = globalThis.setTimeout
    const unrefSpy = jest.fn()
    jest.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(fn, ms, ...args)
      const origUnref = handle.unref?.bind(handle)
      handle.unref = () => {
        unrefSpy()
        return origUnref ? origUnref() : handle
      }
      return handle
    }) as typeof setTimeout)

    const reportError = jest.fn()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    })
    enableDeferredShutdown()

    const deferred = Promise.withResolvers<void>()
    registerDeferredShutdownHook('fast-bounded', () => deferred.promise, { deadlineMs: 500 })

    const drainPromise = runDeferredShutdownHooks()
    expect(unrefSpy).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(1)

    deferred.resolve()
    await drainPromise

    expect(jest.getTimerCount()).toBe(0)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('unrefs the deadline timer during fire-and-forget immediate signal drain and clears it on settle', async () => {
    jest.useFakeTimers()
    const initialSigterm = process.listenerCount('SIGTERM')
    const realSetTimeout = globalThis.setTimeout
    const unrefSpy = jest.fn()
    jest.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(fn, ms, ...args)
      const origUnref = handle.unref?.bind(handle)
      handle.unref = () => {
        unrefSpy()
        return origUnref ? origUnref() : handle
      }
      return handle
    }) as typeof setTimeout)

    const deferred = Promise.withResolvers<void>()
    registerDeferredShutdownHook('signal-bounded', () => deferred.promise, { deadlineMs: 500 })

    const listener = process.listeners('SIGTERM')[initialSigterm] as (() => void) | undefined
    if (listener) process.off('SIGTERM', listener)
    listener?.()

    expect(unrefSpy).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(1)

    deferred.resolve()
    await jest.advanceTimersByTimeAsync(0)

    expect(jest.getTimerCount()).toBe(0)
  })

  it('reports deferred_shutdown_failed (not timeout) and clears timer when a bounded hook rejects before its deadline', async () => {
    jest.useFakeTimers()
    const reportError = jest.fn()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    })
    enableDeferredShutdown()

    registerDeferredShutdownHook(
      'failing-bounded',
      async () => { throw new Error('boom before deadline') },
      { deadlineMs: 500 },
    )

    await runDeferredShutdownHooks()

    expect(jest.getTimerCount()).toBe(0)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'runtime',
        code: 'runtime.deferred_shutdown_failed',
        attributes: { hookId: 'failing-bounded' },
      }),
    )
  })

  it('leaves hooks registered without a deadline unbounded as before', async () => {
    jest.useFakeTimers()
    const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout')
    const reportError = jest.fn()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    })
    enableDeferredShutdown()

    const deferred = Promise.withResolvers<void>()
    registerDeferredShutdownHook('unbounded-hook', () => deferred.promise)

    let drained = false
    const drainPromise = runDeferredShutdownHooks().then(() => {
      drained = true
    })

    expect(setTimeoutSpy).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(60_000)
    expect(drained).toBe(false)
    expect(reportError).not.toHaveBeenCalled()

    deferred.resolve()
    await drainPromise
    expect(drained).toBe(true)
    expect(reportError).not.toHaveBeenCalled()
  })
})
