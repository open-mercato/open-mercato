import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { assertStrictNativeLifecycleUnavailable, cleanupNativeEnvironment, finalizeNativeSetup, createNativeLifecycle, executeEphemeralBootPipeline, NativeLifecycleError } from '../native-lifecycle'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ getTelemetryRuntime: jest.fn(() => undefined) }))

function cleanupOptions(lifecycle = createNativeLifecycle()) {
  return {
    lifecycle,
    bootProcesses: [jest.fn(async () => undefined)],
    stopApplication: jest.fn(async () => undefined),
    databaseStart: Promise.resolve({ stop: jest.fn(async () => undefined) }),
    cleanupObservedDatabase: jest.fn(async () => undefined),
    clearState: jest.fn(async () => undefined),
    releaseRuntimeLock: jest.fn(async () => undefined),
    releaseSetupLock: jest.fn(async () => undefined),
    dispose: jest.fn(),
  }
}

describe('native lifecycle without native resources', () => {
  afterEach(() => { jest.mocked(getTelemetryRuntime).mockReturnValue(undefined) })

  it('retains telemetry failures without interrupting later cleanup', async () => {
    const operation = new Error('stop failed')
    const reporting = new Error('report failed')
    jest.mocked(getTelemetryRuntime).mockReturnValue({ reportError: () => { throw reporting } } as unknown as ReturnType<typeof getTelemetryRuntime>)
    const later = jest.fn(async () => undefined)
    const lifecycle = createNativeLifecycle()
    const failures = await lifecycle.cleanup([{ phase: 'stop', run: async () => { throw operation } }, { phase: 'release', run: later }])
    expect(later).toHaveBeenCalledTimes(1)
    expect(failures.map((entry) => entry.error)).toEqual([operation, reporting])
  })
  it.each([true, false, {}, null])('refuses any defined strict request before a native operation: %p', (request) => {
    expect(() => assertStrictNativeLifecycleUnavailable(request)).toThrow('pre-hook/lost-create-response')
  })

  it('keeps unspecified ordinary callers compatible', () => {
    expect(() => assertStrictNativeLifecycleUnavailable(undefined)).not.toThrow()
  })

  it('refuses phase admission before effects and retains admission failure', async () => {
    const denied = new Error('admission denied')
    const task = jest.fn(async () => undefined)
    const lifecycle = createNativeLifecycle({ beforePhase: () => { throw denied } })
    await expect(lifecycle.run('initialize', task)).rejects.toBe(denied)
    expect(task).not.toHaveBeenCalled()
    expect(lifecycle.snapshot().events).toEqual([{ sequence: 1, phase: 'initialize', outcome: 'FAILED' }])
  })

  it('stores producer identity before an observer can fail', async () => {
    const observerError = new Error('observer failed')
    const lifecycle = createNativeLifecycle({ onEvent: () => { throw observerError } })
    await expect(lifecycle.observe('created', 'actual-driver-id')).rejects.toBe(observerError)
    expect(lifecycle.snapshot()).toMatchObject({ events: [{ resourceId: 'actual-driver-id', outcome: 'OBSERVED' }], failureCount: 1, fullNativeCoverage: false })
  })

  it('retains the actual child exit before success observers', async () => {
    const observations: unknown[] = []
    const lifecycle = createNativeLifecycle({ onEvent: (event) => { if (event.outcome === 'SUCCEEDED') observations.push(lifecycle.snapshot().events) } })
    await lifecycle.run('build', async () => lifecycle.recordChildExit('child-exit', { pid: 73, exitCode: 0, signalCode: null }))
    expect(observations).toEqual([[expect.anything(), { sequence: 2, phase: 'child-exit', outcome: 'OBSERVED', childExit: { pid: 73, exitCode: 0, signal: null } }, expect.anything()]])
  })

  it('retains primary startup error independently from an observer error', async () => {
    const startup = new Error('startup failed')
    const observer = new Error('observer failed')
    const lifecycle = createNativeLifecycle({ onEvent: (event) => { if (event.outcome === 'FAILED') throw observer } })
    const error = await lifecycle.run('database-startup', async () => { throw startup }).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(NativeLifecycleError)
    expect((error as NativeLifecycleError).cause).toBe(startup)
    expect((error as NativeLifecycleError).failures.map((entry) => entry.error)).toEqual([startup, observer])
  })

  it('continues every owned cleanup stage despite observer failures', async () => {
    const lifecycle = createNativeLifecycle({ onEvent: () => { throw new Error('observer failure') } })
    const first = jest.fn(async () => { throw new Error('first cleanup failed') })
    const second = jest.fn(async () => undefined)
    const failures = await lifecycle.cleanup([{ phase: 'first', run: first }, { phase: 'second', run: second }])
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    expect(failures.map((entry) => entry.phase)).toEqual(['first:observer', 'first', 'first:observer', 'second:observer', 'second:observer'])
    expect(lifecycle.snapshot().events.map((event) => event.outcome)).toEqual(['STARTED', 'FAILED', 'STARTED', 'SUCCEEDED'])
  })

  it('cleans known failed-start resources and preserves the rejected startup outcome', async () => {
    const original = new Error('driver start rejected')
    const options = { ...cleanupOptions(), databaseStart: Promise.reject(original) }
    const report = await cleanupNativeEnvironment(options)
    expect(report.startupFailed).toBe(true)
    expect(report.startupFailure).toBe(original)
    expect(options.cleanupObservedDatabase).toHaveBeenCalledTimes(1)
    expect(options.clearState).toHaveBeenCalledTimes(1)
    expect(options.releaseRuntimeLock).toHaveBeenCalledTimes(1)
    expect(options.releaseSetupLock).toHaveBeenCalledTimes(1)
    expect(options.dispose).toHaveBeenCalledTimes(1)
    expect(report.cleanupFailures).toEqual([])
  })

  it('does not let database stop or lock release failure skip state/setup/disposal', async () => {
    const stopped = new Error('database stop failed')
    const runtime = new Error('runtime release failed')
    const setup = new Error('setup release failed')
    const options = cleanupOptions()
    options.databaseStart = Promise.resolve({ stop: jest.fn(async () => { throw stopped }) })
    options.releaseRuntimeLock.mockRejectedValue(runtime)
    options.releaseSetupLock.mockRejectedValue(setup)
    const report = await cleanupNativeEnvironment(options)
    expect(options.cleanupObservedDatabase).toHaveBeenCalledTimes(1)
    expect(options.clearState).toHaveBeenCalledTimes(1)
    expect(options.dispose).toHaveBeenCalledTimes(1)
    expect(report.cleanupFailures.map((failure) => failure.error)).toEqual([stopped, runtime, setup])
  })

  it('retains each independent cleanup failure after an earlier failure', async () => {
    const options = cleanupOptions()
    options.bootProcesses[0].mockRejectedValue(new Error('boot child failed'))
    options.stopApplication.mockRejectedValue(new Error('app failed'))
    options.clearState.mockRejectedValue(new Error('state failed'))
    options.dispose.mockImplementation(() => { throw new Error('dispose failed') })
    const report = await cleanupNativeEnvironment(options)
    expect(report.cleanupFailures.map((failure) => failure.phase)).toEqual(['boot-process-stop:0', 'application-stop', 'state-clear', 'shutdown-handlers-dispose'])
    expect(options.releaseRuntimeLock).toHaveBeenCalledTimes(1)
    expect(options.releaseSetupLock).toHaveBeenCalledTimes(1)
  })

  it('uses the ordinary database handle once without fallback when stop succeeds', async () => {
    const options = cleanupOptions()
    const database = await options.databaseStart
    const report = await cleanupNativeEnvironment(options)
    expect(database.stop).toHaveBeenCalledTimes(1)
    expect(options.cleanupObservedDatabase).not.toHaveBeenCalled()
    expect(report.cleanupFailures).toEqual([])
  })

  it.each(['cached', 'prebuilt'] as const)('preserves %s boot order and records database success before consumer/init', async (buildMode) => {
    const calls: string[] = []
    const lifecycle = createNativeLifecycle()
    const result = await executeEphemeralBootPipeline({
      buildMode, concurrentBoot: true, lifecycle,
      startDatabase: async () => { calls.push('database'); return { ready: true } },
      onDatabaseReady: () => {
        expect(lifecycle.snapshot().events.at(-1)).toMatchObject({ phase: 'database-startup', outcome: 'SUCCEEDED' })
        calls.push('consumer')
      },
      runInitialize: async () => { calls.push('initialize') },
      runPackageBuildPipeline: async () => { calls.push('packages') },
      runAppBuild: async () => { calls.push('app') },
    })
    expect(result).toEqual({ ready: true })
    expect(calls).toEqual(['database', 'consumer', 'initialize'])
  })

  it('preserves sequential rebuild order without optional controls', async () => {
    const calls: string[] = []
    await executeEphemeralBootPipeline({
      buildMode: 'rebuild', concurrentBoot: false,
      startDatabase: async () => { calls.push('database'); return {} },
      onDatabaseReady: () => { calls.push('consumer') },
      runInitialize: async () => { calls.push('initialize') },
      runPackageBuildPipeline: async () => { calls.push('packages') },
      runAppBuild: async () => { calls.push('app') },
    })
    expect(calls).toEqual(['packages', 'database', 'consumer', 'initialize', 'app'])
  })

  it('does not initialize when a database success observer fails', async () => {
    const observer = new Error('observer unavailable')
    const lifecycle = createNativeLifecycle({ onEvent: (event) => { if (event.phase === 'database-startup' && event.outcome === 'SUCCEEDED') throw observer } })
    const initialize = jest.fn(async () => undefined)
    await expect(executeEphemeralBootPipeline({ buildMode: 'cached', concurrentBoot: true, lifecycle, startDatabase: async () => ({}), runInitialize: initialize, runPackageBuildPipeline: async () => undefined, runAppBuild: async () => undefined })).rejects.toBe(observer)
    expect(initialize).not.toHaveBeenCalled()
    expect(lifecycle.snapshot().events).toContainEqual(expect.objectContaining({ phase: 'database-startup', outcome: 'SUCCEEDED' }))
  })

  it('preserves concurrent boot barriers for ordinary callers', async () => {
    const calls: string[] = []
    let releasePackages!: () => void
    const packages = new Promise<void>((resolve) => { releasePackages = resolve })
    const running = executeEphemeralBootPipeline({
      buildMode: 'rebuild', concurrentBoot: true,
      startDatabase: async () => { calls.push('database'); return {} },
      runPackageBuildPipeline: async () => { calls.push('packages'); await packages },
      runInitialize: async () => { calls.push('initialize') },
      runAppBuild: async () => { calls.push('app') },
    })
    await Promise.resolve()
    expect(calls).toEqual(['database', 'packages'])
    releasePackages()
    await running
    expect(calls).toEqual(['database', 'packages', 'initialize', 'app'])
  })

  it('waits for the concurrent sibling to settle after abort before returning failure', async () => {
    const original = new Error('database startup failed')
    let siblingSettled = false
    const initialize = jest.fn(async () => undefined)
    const running = executeEphemeralBootPipeline({
      buildMode: 'rebuild', concurrentBoot: true,
      startDatabase: async () => { throw original },
      runPackageBuildPipeline: async (signal) => { await new Promise<void>((resolve) => { signal?.addEventListener('abort', () => { siblingSettled = true; resolve() }, { once: true }) }) },
      runInitialize: initialize,
      runAppBuild: async () => undefined,
    })
    await expect(running).rejects.toBe(original)
    expect(siblingSettled).toBe(true)
    expect(initialize).not.toHaveBeenCalled()
  })


  it('tears down a ready environment if final setup-lock release fails', async () => {
    const releaseError = new Error('setup release failed')
    const stop = jest.fn(async () => undefined)
    const failure = await finalizeNativeSetup({ lifecycle: createNativeLifecycle(), releaseSetupLock: async () => { throw releaseError }, stop, bootFailed: false, bootFailure: undefined }).catch((error: unknown) => error)
    expect(stop).toHaveBeenCalledTimes(1)
    expect((failure as NativeLifecycleError).cause).toBe(releaseError)
    expect((failure as NativeLifecycleError).failures.map((entry) => entry.error)).toEqual([releaseError])
  })

  it('preserves boot failure alongside final release failure without repeating teardown', async () => {
    const startup = new Error('original startup failed')
    const release = new Error('release also failed')
    const stop = jest.fn(async () => undefined)
    const failure = await finalizeNativeSetup({ lifecycle: createNativeLifecycle(), releaseSetupLock: async () => { throw release }, stop, bootFailed: true, bootFailure: startup }).catch((error: unknown) => error)
    expect(stop).not.toHaveBeenCalled()
    expect((failure as NativeLifecycleError).cause).toBe(startup)
    expect((failure as NativeLifecycleError).failures.map((entry) => entry.error)).toEqual([release])
  })


  it('does not fabricate a child exit from a spawn error or duplicate exit event', () => {
    const child = Object.assign(new EventEmitter(), { pid: undefined as number | undefined, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null })
    child.on('error', () => undefined)
    const lifecycle = createNativeLifecycle()
    lifecycle.trackChildExit('boot-child-exit', child as unknown as ChildProcess)
    child.emit('error', new Error('spawn failed without child'))
    expect(lifecycle.snapshot().events).toEqual([])
    child.pid = 73
    child.exitCode = 1
    child.emit('exit', 1, null)
    child.emit('exit', 1, null)
    expect(lifecycle.snapshot().events).toEqual([{ sequence: 1, phase: 'boot-child-exit', outcome: 'OBSERVED', childExit: { pid: 73, exitCode: 1, signal: null } }])
  })

})
