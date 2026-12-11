import {
  disableDeferredShutdown,
  enableDeferredShutdown,
  isDeferredShutdownEnabled,
  registerDeferredShutdownHook,
  resetDeferredShutdownForTests,
  runDeferredShutdownHooks,
} from '../deferred-shutdown'
import { registerTelemetryRuntime, resetTelemetryRuntime, type TelemetryRuntime } from '../../telemetry/runtime'

describe('deferred shutdown registry', () => {
  afterEach(() => {
    resetDeferredShutdownForTests()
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
      }),
    )
  })

  it('unregister only removes its own hook and detaches listeners when empty', () => {
    const initialSigterm = process.listenerCount('SIGTERM')
    const first = jest.fn()
    const second = jest.fn()

    const unregisterFirst = registerDeferredShutdownHook('same-id', first)
    const unregisterSecond = registerDeferredShutdownHook('same-id', second)

    // Unregistering the superseded hook must not remove the replacement.
    unregisterFirst()
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1)

    unregisterSecond()
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)
  })
})
