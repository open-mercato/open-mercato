import {
  registerDeferredShutdownHook,
  resetDeferredShutdownForTests,
} from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { flushBeforeExit } from '../flush-before-exit'

describe('flushBeforeExit', () => {
  let warn: jest.SpyInstance

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
    resetDeferredShutdownForTests()
    resetTelemetryRuntime()
  })

  it('runs broadcasts, deferred shutdown hooks, and telemetry in order', async () => {
    const order: string[] = []
    await flushBeforeExit({
      flushBroadcasts: async () => { order.push('broadcasts') },
      runShutdownHooks: async () => { order.push('shutdown-hooks') },
      flushTelemetry: async () => { order.push('telemetry') },
    })
    expect(order).toEqual(['broadcasts', 'shutdown-hooks', 'telemetry'])
  })

  it('runs registered deferred shutdown hooks once by default before flushing telemetry', async () => {
    const order: string[] = []
    const reportError = jest.fn(() => { order.push('telemetry:report') })
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => { order.push('telemetry:shutdown') },
    })

    const regularHook = jest.fn(async () => { order.push('hook:regular') })
    registerDeferredShutdownHook('cli:regular', regularHook)
    registerDeferredShutdownHook('cli:hung', () => new Promise<void>(() => {}), { deadlineMs: 20 })

    await expect(flushBeforeExit({
      flushBroadcasts: async () => { order.push('broadcasts') },
      flushTelemetry: async () => { order.push('telemetry:flush') },
    })).resolves.toBeUndefined()

    expect(regularHook).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'runtime',
        code: 'runtime.deferred_shutdown_timeout',
        attributes: { hookId: 'cli:hung', deadlineMs: 20 },
      }),
    )
    expect(order).toEqual([
      'broadcasts',
      'hook:regular',
      'telemetry:report',
      'telemetry:flush',
    ])

    // Calling flushBeforeExit again does not re-run already drained hooks.
    await flushBeforeExit({
      flushBroadcasts: async () => {},
      flushTelemetry: async () => {},
    })
    expect(regularHook).toHaveBeenCalledTimes(1)
  })

  it('still runs shutdown hooks and flushes telemetry, with a warning, when the broadcast flush fails', async () => {
    const runShutdownHooks = jest.fn().mockResolvedValue(undefined)
    const flushTelemetry = jest.fn().mockResolvedValue(undefined)
    await expect(flushBeforeExit({
      flushBroadcasts: async () => { throw new Error('connection terminated') },
      runShutdownHooks,
      flushTelemetry,
    })).resolves.toBeUndefined()
    expect(runShutdownHooks).toHaveBeenCalledTimes(1)
    expect(flushTelemetry).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection terminated'))
  })

  it('still flushes telemetry, with a warning, when the shutdown hooks step rejects', async () => {
    const flushTelemetry = jest.fn().mockResolvedValue(undefined)
    await expect(flushBeforeExit({
      flushBroadcasts: async () => {},
      runShutdownHooks: async () => { throw new Error('shutdown step boom') },
      flushTelemetry,
    })).resolves.toBeUndefined()
    expect(flushTelemetry).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('shutdown step boom'))
  })
})
