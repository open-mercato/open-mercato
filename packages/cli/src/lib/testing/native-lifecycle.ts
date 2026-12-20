import type { ChildProcess } from 'node:child_process'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

export type NativeLifecycleEvent = Readonly<{
  sequence: number
  phase: string
  outcome: 'STARTED' | 'SUCCEEDED' | 'FAILED' | 'OBSERVED'
  resourceId?: string
  childExit?: Readonly<{ pid: number | null; exitCode: number | null; signal: string | null }>
}>

export type NativeLifecycleFailure = Readonly<{
  phase: string
  error: unknown
}>

export type NativeLifecycleSnapshot = Readonly<{
  events: readonly NativeLifecycleEvent[]
  failureCount: number
  fullNativeCoverage: false
}>

export type NativeCleanupStage = {
  phase: string
  run: () => void | Promise<unknown>
}

export class NativeLifecycleError extends AggregateError {
  readonly failures: readonly NativeLifecycleFailure[]

  constructor(primary: unknown, failures: readonly NativeLifecycleFailure[]) {
    super(failures.map((failure) => failure.error), '[internal] Native lifecycle failed; inspect retained phase failures.', { cause: primary })
    this.name = 'NativeLifecycleError'
    this.failures = Object.freeze([...failures])
  }
}

export function assertStrictNativeLifecycleUnavailable(request: unknown): void {
  if (request !== undefined) {
    throw new Error('[internal] Strict native lifecycle unavailable: pre-hook/lost-create-response ownership, independent native cleanup and admitted supervisor/input producers are not supported.')
  }
}

export type NativeLifecycle = ReturnType<typeof createNativeLifecycle>

export function createNativeLifecycle(options: {
  beforePhase?: (phase: string) => void | Promise<void>
  onEvent?: (event: NativeLifecycleEvent) => void | Promise<void>
} = {}) {
  const events: NativeLifecycleEvent[] = []
  const failures: NativeLifecycleFailure[] = []
  const retain = (phase: string, error: unknown) => {
    failures.push(Object.freeze({ phase, error }))
    try {
      getTelemetryRuntime()?.reportError(error, { module: 'cli', code: 'cli.native_lifecycle_failed', attributes: { phase: phase.split(':', 1)[0] } })
    } catch (reportingError) {
      failures.push(Object.freeze({ phase: `${phase}:telemetry`, error: reportingError }))
    }
  }
  const record = (phase: string, outcome: NativeLifecycleEvent['outcome'], resourceId?: string) => {
    const event = Object.freeze({ sequence: events.length + 1, phase, outcome, ...(resourceId === undefined ? {} : { resourceId }) })
    events.push(event)
    return event
  }
  const notify = async (event: NativeLifecycleEvent) => {
    try {
      await options.onEvent?.(event)
    } catch (error) {
      retain(`${event.phase}:observer`, error)
      throw error
    }
  }
  const failure = (primary: unknown) => {
    const additional = failures.filter((entry) => entry.error !== primary)
    return additional.length ? new NativeLifecycleError(primary, failures) : primary
  }
  const recordChildExit = (phase: string, child: { pid?: number; exitCode: number | null; signalCode: string | null }): void => {
    events.push(Object.freeze({ sequence: events.length + 1, phase, outcome: 'OBSERVED', childExit: Object.freeze({ pid: child.pid ?? null, exitCode: child.exitCode, signal: child.signalCode }) }))
  }
  return {
    snapshot(): NativeLifecycleSnapshot {
      return Object.freeze({ events: Object.freeze([...events]), failureCount: failures.length, fullNativeCoverage: false })
    },
    failure,
    recordChildExit,
    trackChildExit(phase: string, child: Pick<ChildProcess, 'once' | 'pid' | 'exitCode' | 'signalCode'>): void {
      child.once('exit', () => recordChildExit(phase, child))
    },
    async observe(phase: string, resourceId: string): Promise<void> {
      await notify(record(phase, 'OBSERVED', resourceId))
    },
    async run<T>(phase: string, task: () => Promise<T>): Promise<T> {
      const firstFailure = failures.length
      const phaseFailure = (primary: unknown) => {
        const current = failures.slice(firstFailure)
        return current.some((entry) => entry.error !== primary) ? new NativeLifecycleError(primary, current) : primary
      }
      try {
        await options.beforePhase?.(phase)
      } catch (error) {
        retain(`${phase}:admission`, error)
        const event = record(phase, 'FAILED')
        try { await notify(event) } catch {}
        throw phaseFailure(error)
      }
      await notify(record(phase, 'STARTED'))
      let result: T
      try {
        result = await task()
      } catch (error) {
        retain(phase, error)
        const event = record(phase, 'FAILED')
        try { await notify(event) } catch {}
        throw phaseFailure(error)
      }
      await notify(record(phase, 'SUCCEEDED'))
      return result
    },
    async cleanup(stages: readonly NativeCleanupStage[]): Promise<readonly NativeLifecycleFailure[]> {
      const firstFailure = failures.length
      for (const stage of stages) {
        try { await notify(record(stage.phase, 'STARTED')) } catch {}
        let outcome: NativeLifecycleEvent['outcome'] = 'SUCCEEDED'
        try {
          await stage.run()
        } catch (error) {
          outcome = 'FAILED'
          retain(stage.phase, error)
        }
        try { await notify(record(stage.phase, outcome)) } catch {}
      }
      return Object.freeze(failures.slice(firstFailure))
    },
  }
}

export type EphemeralBootPipelineOptions<TDatabase> = {
  buildMode: 'rebuild' | 'cached' | 'prebuilt'
  concurrentBoot: boolean
  lifecycle?: NativeLifecycle
  startDatabase: () => Promise<TDatabase>
  onDatabaseReady?: (database: TDatabase) => void
  runPackageBuildPipeline: (signal?: AbortSignal) => Promise<void>
  runInitialize: (database: TDatabase, signal?: AbortSignal) => Promise<void>
  runAppBuild: (signal?: AbortSignal) => Promise<void>
}

async function runConcurrentBootPair<TLeft, TRight>(
  leftTask: (signal: AbortSignal) => Promise<TLeft>,
  rightTask: (signal: AbortSignal) => Promise<TRight>,
): Promise<[TLeft, TRight]> {
  const controller = new AbortController()
  let hasError = false
  let firstError: unknown = null

  const runBranch = async <T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    try {
      return await task(controller.signal)
    } catch (error) {
      if (!hasError) {
        hasError = true
        firstError = error
        controller.abort(error)
      }
      throw error
    }
  }

  const [leftResult, rightResult] = await Promise.allSettled([
    runBranch(leftTask),
    runBranch(rightTask),
  ])

  if (hasError) {
    throw firstError
  }
  if (leftResult.status === 'rejected') {
    throw leftResult.reason
  }
  if (rightResult.status === 'rejected') {
    throw rightResult.reason
  }
  return [leftResult.value, rightResult.value]
}

export async function executeEphemeralBootPipeline<TDatabase>(
  options: EphemeralBootPipelineOptions<TDatabase>,
): Promise<TDatabase> {
  const runPhase = <T>(phase: string, task: () => Promise<T>): Promise<T> => options.lifecycle ? options.lifecycle.run(phase, task) : task()
  if (options.buildMode !== 'rebuild') {
    const database = await runPhase('database-startup', options.startDatabase)
    options.onDatabaseReady?.(database)
    await runPhase('initialize', () => options.runInitialize(database))
    return database
  }

  if (!options.concurrentBoot) {
    await runPhase('package-build-pipeline', options.runPackageBuildPipeline)
    const database = await runPhase('database-startup', options.startDatabase)
    options.onDatabaseReady?.(database)
    await runPhase('initialize', () => options.runInitialize(database))
    await runPhase('app-build', options.runAppBuild)
    return database
  }

  const [database] = await runConcurrentBootPair(
    async () => {
      const started = await runPhase('database-startup', options.startDatabase)
      options.onDatabaseReady?.(started)
      return started
    },
    (signal) => runPhase('package-build-pipeline', () => options.runPackageBuildPipeline(signal)),
  )

  await runConcurrentBootPair(
    (signal) => runPhase('initialize', () => options.runInitialize(database, signal)),
    (signal) => runPhase('app-build', () => options.runAppBuild(signal)),
  )

  return database
}


export async function cleanupNativeEnvironment<TDatabase extends { stop: () => Promise<unknown> }>(options: {
  lifecycle: NativeLifecycle
  bootProcesses: readonly (() => Promise<unknown>)[]
  stopApplication: () => Promise<unknown>
  databaseStart: Promise<TDatabase> | null
  cleanupObservedDatabase: () => Promise<unknown>
  clearState: () => Promise<unknown>
  releaseRuntimeLock: () => Promise<unknown>
  releaseSetupLock: () => Promise<unknown>
  dispose: () => void | Promise<unknown>
}) {
  let database: TDatabase | null = null
  let startupFailure: unknown
  let startupFailed = false
  let stopFailed = false
  const cleanupFailures = await options.lifecycle.cleanup([
    ...options.bootProcesses.map((run, index) => ({ phase: `boot-process-stop:${index}`, run })),
    { phase: 'application-stop', run: options.stopApplication },
    { phase: 'database-start-settlement', run: async () => {
      if (!options.databaseStart) return
      try {
        database = await options.databaseStart
      } catch (error) {
        startupFailed = true
        startupFailure = error
        getTelemetryRuntime()?.reportError(error, { module: 'cli', code: 'cli.database_start_rejected' })
      }
    } },
    { phase: 'database-stop', run: async () => {
      if (!database) return
      try {
        await database.stop()
      } catch (error) {
        stopFailed = true
        throw error
      }
    } },
    { phase: 'database-known-resource-cleanup', run: async () => {
      if (startupFailed || stopFailed) await options.cleanupObservedDatabase()
    } },
    { phase: 'state-clear', run: options.clearState },
    { phase: 'runtime-lock-release', run: options.releaseRuntimeLock },
    { phase: 'setup-lock-release', run: options.releaseSetupLock },
    { phase: 'shutdown-handlers-dispose', run: options.dispose },
  ])
  return Object.freeze({ startupFailed, startupFailure, cleanupFailures })
}

export async function finalizeNativeSetup(options: {
  lifecycle: NativeLifecycle
  releaseSetupLock: () => Promise<unknown>
  stop: (() => Promise<unknown>) | null
  bootFailed: boolean
  bootFailure: unknown
}): Promise<void> {
  const failures = [...await options.lifecycle.cleanup([{ phase: 'setup-lock-finalize', run: options.releaseSetupLock }])]
  if (!failures.length) return
  if (!options.bootFailed && options.stop) {
    failures.push(...await options.lifecycle.cleanup([{ phase: 'failed-setup-environment-stop', run: options.stop }]))
  }
  throw new NativeLifecycleError(options.bootFailed ? options.bootFailure : failures[0].error, failures)
}
