/**
 * Lazy queue worker supervisor.
 *
 * Replaces `mercato queue worker --all` with a lightweight watcher that
 * starts a per-queue worker process only after the first ready job appears
 * on that queue. Discovered queues with no jobs stay completely idle.
 *
 * Design:
 *   - Probes every queue on a configurable interval using
 *     `getQueuePendingProbe()` from `@open-mercato/queue`.
 *   - The first non-error probe with `ready > 0` triggers `spawn('node', [
 *     mercatoBin, 'queue', 'worker', queueName ])`.
 *   - Each spawned child inherits stdio so its logs flow through the
 *     surrounding dev runtime.
 *   - On unexpected exit while jobs are still pending, the supervisor
 *     restarts the worker if `restartOnUnexpectedExit` is enabled.
 *   - On `close()`, all active children receive SIGTERM and the supervisor
 *     waits for them to exit before resolving.
 *
 * Probes never invoke handlers, never create BullMQ Workers, and never
 * import generated worker handler modules. The contract is preserved by
 * `getQueuePendingProbe()`.
 */

import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import {
  getQueuePendingProbe,
  type QueuePendingProbeResult,
  type QueueStrategyType,
} from '@open-mercato/queue'
import { isExternalQueueSelected, resolveQueueSelection } from '@open-mercato/queue/driver-runtime'
import type { ModuleWorker } from '@open-mercato/shared/modules/registry'
import { resolveLazyWorkerLimits, type LazyWorkerSpawnMode } from './auto-spawn-workers'

export type SupervisorWorkerDescriptor = Pick<
  ModuleWorker,
  'id' | 'moduleId' | 'queue' | 'concurrency'
>

export type LazySupervisorSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export type LazySupervisorProbeFn = (
  queueName: string,
  strategy: QueueStrategyType,
) => Promise<QueuePendingProbeResult>

export type LazyWorkerSupervisorOptions = {
  mercatoBin: string
  appDir: string
  runtimeEnv: NodeJS.ProcessEnv
  workers: readonly SupervisorWorkerDescriptor[]
  pollMs: number
  restartOnUnexpectedExit: boolean
  spawnMode?: LazyWorkerSpawnMode
  strategy?: QueueStrategyType
  /** Start the shared worker even with no ready queue jobs (for an embedded scheduler). */
  shouldStartSharedWorker?: () => Promise<boolean>
  /** Restart the shared worker with no ready queue jobs after an unexpected exit. */
  shouldRestartSharedWorker?: () => Promise<boolean>
  /** Extra arguments for the shared worker command only. */
  sharedWorkerArgs?: readonly string[]
  /** Override for tests. Defaults to `child_process.spawn`. */
  spawnFn?: LazySupervisorSpawnFn
  /** Override for tests. Defaults to `getQueuePendingProbe`. */
  probeFn?: LazySupervisorProbeFn
  /** Logger override. Defaults to `console`. */
  logger?: Pick<Console, 'log' | 'warn' | 'error'>
  onSpawn?: (queueName: string, child: ChildProcess) => void
  onChildExit?: (
    queueName: string,
    code: number | null,
    signal: NodeJS.Signals | null,
  ) => void
}

export type LazyWorkerSupervisorHandle = {
  /** Set of queue names whose worker has started at least once. */
  readonly startedQueues: ReadonlySet<string>
  /** Currently running child process per queue (if any). */
  getActiveChild(queueName: string): ChildProcess | undefined
  /** Stop polling, kill children, wait for exit. Idempotent. */
  close(): Promise<void>
  /** Resolves when the watcher loop has stopped (after `close()`). */
  done: Promise<void>
}

type QueueGroup = {
  queueName: string
  concurrency: number
  workerCount: number
}

function groupWorkersByQueue(workers: readonly SupervisorWorkerDescriptor[]): QueueGroup[] {
  const groups = new Map<string, QueueGroup>()
  for (const worker of workers) {
    const existing = groups.get(worker.queue)
    if (existing) {
      existing.workerCount += 1
      if (worker.concurrency > existing.concurrency) {
        existing.concurrency = worker.concurrency
      }
    } else {
      groups.set(worker.queue, {
        queueName: worker.queue,
        concurrency: Math.max(worker.concurrency, 1),
        workerCount: 1,
      })
    }
  }
  return [...groups.values()].sort((a, b) => a.queueName.localeCompare(b.queueName))
}

const PROBE_ERROR_LOG_THROTTLE_MS = 60_000

function buildQueueWorkerEnv(env: NodeJS.ProcessEnv, maxOldSpaceMb: number | undefined): NodeJS.ProcessEnv {
  if (maxOldSpaceMb === undefined) return env

  const inheritedOptions = env.NODE_OPTIONS?.match(/(?:[^\s"]|"(?:\\.|[^"\\])*")+/g) ?? []
  const nodeOptions: string[] = []
  for (let index = 0; index < inheritedOptions.length; index += 1) {
    const option = inheritedOptions[index]
    const [flag, value] = option.replaceAll('"', '').replaceAll('_', '-').split('=', 2)
    if (flag === '--max-old-space-size-percentage') {
      if (value === undefined) index += 1
    } else {
      nodeOptions.push(option)
    }
  }
  nodeOptions.push(`--max-old-space-size=${maxOldSpaceMb}`)
  return { ...env, NODE_OPTIONS: nodeOptions.join(' ') }
}

export function startLazyWorkerSupervisor(
  options: LazyWorkerSupervisorOptions,
): LazyWorkerSupervisorHandle {
  const logger = options.logger ?? console
  const strategy: QueueStrategyType = options.strategy ?? resolveQueueSelection(options.runtimeEnv).baseline
  const spawnMode: LazyWorkerSpawnMode = options.spawnMode ?? 'per-queue'
  const { idleExitMs: configuredIdleExitMs, maxSpawnsPerTick, maxOldSpaceMb } = resolveLazyWorkerLimits(
    spawnMode === 'per-queue' ? options.runtimeEnv : {},
  )
  const idleExitMs = process.platform === 'win32' ? undefined : configuredIdleExitMs
  const queueWorkerEnv = buildQueueWorkerEnv(options.runtimeEnv, maxOldSpaceMb)
  const probe: LazySupervisorProbeFn = options.probeFn
    ?? ((queueName) => getQueuePendingProbe(queueName, strategy))
  const groups = groupWorkersByQueue(options.workers)
  const eagerQueues = new Set(groups.filter(({ queueName }) =>
    isExternalQueueSelected(queueName, options.runtimeEnv),
  ).map(({ queueName }) => queueName))

  const startedQueues = new Set<string>()
  const activeChildren = new Map<string, ChildProcess>()
  const startingQueues = new Set<string>()
  const idleSince = new WeakMap<ChildProcess, number>()
  const reapingChildren = new WeakSet<ChildProcess>()
  const pendingEagerStarts = maxSpawnsPerTick === undefined ? [] : [...eagerQueues]
  let nextSpawnIndex = 0
  let activeSharedChild: ChildProcess | undefined
  let startingSharedWorker = false
  const probeErrorLastLoggedAt = new Map<string, number>()

  let stopping = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let watchPromiseResolve: (() => void) | null = null
  const done = new Promise<void>((resolve) => {
    watchPromiseResolve = resolve
  })

  if (groups.length === 0) {
    logger.warn(
      '[lazy-supervisor] No queues discovered. Idle until queues are registered or run `yarn generate`.',
    )
  } else {
    logger.log(
      `[lazy-supervisor] Watching ${groups.length} queue(s): ${groups
        .map((g) => g.queueName)
        .join(', ')}`,
    )
  }

  const spawnFn: LazySupervisorSpawnFn =
    options.spawnFn ?? ((command, args, opts) => nodeSpawn(command, args as string[], opts))

  const markSharedWorkerStarted = () => {
    for (const group of groups) {
      startedQueues.add(group.queueName)
      activeChildren.set(group.queueName, activeSharedChild as ChildProcess)
    }
  }

  const clearSharedWorker = () => {
    for (const group of groups) {
      if (activeChildren.get(group.queueName) === activeSharedChild) {
        activeChildren.delete(group.queueName)
      }
    }
    activeSharedChild = undefined
  }

  function logProbeError(queueName: string, message: string): void {
    const now = Date.now()
    const lastAt = probeErrorLastLoggedAt.get(queueName) ?? 0
    if (now - lastAt < PROBE_ERROR_LOG_THROTTLE_MS) return
    probeErrorLastLoggedAt.set(queueName, now)
    logger.warn(`[lazy-supervisor] Probe failed for queue "${queueName}": ${message}`)
  }

  function hasQueueDemand(result: QueuePendingProbeResult): boolean {
    return result.ready > 0 || (idleExitMs !== undefined && strategy === 'async' && result.delayedFuture > 0)
  }

  function terminateChild(queueName: string, child: ChildProcess): boolean {
    try {
      return !child.killed && child.kill('SIGTERM')
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.warn(`[lazy-supervisor] Failed to send SIGTERM to "${queueName}": ${message}`)
      return false
    }
  }

  function reapIdleChild(queueName: string, child: ChildProcess, result: QueuePendingProbeResult | null): void {
    if (idleExitMs === undefined || activeChildren.get(queueName) !== child || child.killed) return
    if (!result || result.error || result.ready !== 0 || result.active !== 0 || result.delayedFuture !== 0) {
      idleSince.delete(child)
      return
    }

    const now = performance.now()
    const observedIdleAt = idleSince.get(child)
    if (observedIdleAt === undefined) {
      idleSince.set(child, now)
      return
    }
    if (now - observedIdleAt < idleExitMs) return

    reapingChildren.add(child)
    if (terminateChild(queueName, child)) {
      logger.log(`[lazy-supervisor] Stopping idle worker for queue "${queueName}"`)
    } else {
      reapingChildren.delete(child)
      idleSince.delete(child)
    }
  }

  function spawnQueueWorker(queueName: string): void {
    if (stopping) return
    if (activeChildren.has(queueName)) return
    if (startingQueues.has(queueName)) return
    startingQueues.add(queueName)

    logger.log(`[lazy-supervisor] Pending job detected — starting worker for queue "${queueName}"`)
    const logSpawnFailure = (err: unknown): void => {
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`[lazy-supervisor] Failed to spawn worker for "${queueName}": ${message}`)
    }
    let child: ChildProcess
    try {
      child = spawnFn(
        process.execPath,
        [options.mercatoBin, 'queue', 'worker', queueName],
        {
          stdio: 'inherit',
          env: queueWorkerEnv,
          cwd: options.appDir,
        },
      )
    } catch (err) {
      logSpawnFailure(err)
      return
    } finally {
      startingQueues.delete(queueName)
    }
    if (child.pid === undefined) {
      child.once('error', logSpawnFailure)
      return
    }

    activeChildren.set(queueName, child)
    startedQueues.add(queueName)
    if (options.onSpawn) {
      try {
        options.onSpawn(queueName, child)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        logger.warn(`[lazy-supervisor] onSpawn callback threw for "${queueName}": ${message}`)
      }
    }

    child.on('exit', (code, signal) => {
      activeChildren.delete(queueName)
      if (options.onChildExit) {
        try {
          options.onChildExit(queueName, code, signal)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          logger.warn(`[lazy-supervisor] onChildExit callback threw for "${queueName}": ${message}`)
        }
      }
      if (stopping) return
      const expected = reapingChildren.has(child) || signal === 'SIGTERM' || signal === 'SIGINT'
      if (expected) return
      const reason = code !== null ? `code ${code}` : `signal ${signal ?? 'unknown'}`
      logger.warn(`[lazy-supervisor] Worker for "${queueName}" exited (${reason}).`)
      if (!options.restartOnUnexpectedExit || eagerQueues.has(queueName) || maxSpawnsPerTick !== undefined) return
      void (async () => {
        const result = await safeProbe(queueName)
        if (!result || result.error) return
        if (hasQueueDemand(result)) {
          logger.warn(`[lazy-supervisor] Restarting worker for "${queueName}" because jobs remain pending.`)
          spawnQueueWorker(queueName)
        }
      })()
    })
  }

  function spawnSharedWorker(triggerQueueNames: string[], schedulerTriggered = false): void {
    if (stopping) return
    if (activeSharedChild) return
    if (startingSharedWorker) return
    startingSharedWorker = true

    if (schedulerTriggered) {
      logger.log('[lazy-supervisor] Enabled schedule detected — starting shared worker for all queues')
    } else {
      const triggerSummary = triggerQueueNames.length > 0
        ? ` in ${triggerQueueNames.join(', ')}`
        : ''
      logger.log(`[lazy-supervisor] Pending job detected${triggerSummary} — starting shared worker for all queues`)
    }
    let child: ChildProcess
    try {
      child = spawnFn(
        process.execPath,
        [options.mercatoBin, 'queue', 'worker', '--all', ...(options.sharedWorkerArgs ?? [])],
        {
          stdio: 'inherit',
          env: options.runtimeEnv,
          cwd: options.appDir,
        },
      )
    } catch (err) {
      startingSharedWorker = false
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`[lazy-supervisor] Failed to spawn shared worker: ${message}`)
      return
    }

    activeSharedChild = child
    markSharedWorkerStarted()
    startingSharedWorker = false
    for (const group of groups) {
      if (options.onSpawn) {
        try {
          options.onSpawn(group.queueName, child)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          logger.warn(`[lazy-supervisor] onSpawn callback threw for "${group.queueName}": ${message}`)
        }
      }
    }

    child.on('exit', (code, signal) => {
      clearSharedWorker()
      for (const group of groups) {
        if (options.onChildExit) {
          try {
            options.onChildExit(group.queueName, code, signal)
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            logger.warn(`[lazy-supervisor] onChildExit callback threw for "${group.queueName}": ${message}`)
          }
        }
      }
      if (stopping) return
      const expected = signal === 'SIGTERM' || signal === 'SIGINT'
      if (expected) return
      const reason = code !== null ? `code ${code}` : `signal ${signal ?? 'unknown'}`
      logger.warn(`[lazy-supervisor] Shared worker exited (${reason}).`)
      if (!options.restartOnUnexpectedExit || eagerQueues.size > 0) return
      void (async () => {
        const readyQueues: string[] = []
        for (const group of groups) {
          if (eagerQueues.has(group.queueName)) continue
          const result = await safeProbe(group.queueName)
          if (!result || result.error) continue
          if (result.ready > 0) readyQueues.push(group.queueName)
        }
        if (readyQueues.length > 0) {
          logger.warn('[lazy-supervisor] Restarting shared worker because jobs remain pending.')
          spawnSharedWorker(readyQueues)
          return
        }
        if (options.shouldRestartSharedWorker) {
          try {
            if (await options.shouldRestartSharedWorker()) {
              logger.warn('[lazy-supervisor] Restarting shared worker because an enabled schedule remains.')
              spawnSharedWorker([], true)
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            logger.warn(`[lazy-supervisor] Shared-worker restart condition failed: ${message}`)
          }
        }
      })()
    })
  }

  async function safeProbe(queueName: string): Promise<QueuePendingProbeResult | null> {
    try {
      return await probe(queueName, strategy)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logProbeError(queueName, message)
      return null
    }
  }

  async function tickOnce(): Promise<void> {
    if (stopping) return
    if (groups.length === 0) return
    if (spawnMode === 'shared' && (activeSharedChild || startingSharedWorker)) return
    if (maxSpawnsPerTick !== undefined && pendingEagerStarts.length > 0) {
      for (const queueName of pendingEagerStarts.splice(0, maxSpawnsPerTick)) spawnQueueWorker(queueName)
      return
    }

    const toCheck = groups.filter(({ queueName }) => {
      if (startingQueues.has(queueName)) return false
      const child = activeChildren.get(queueName)
      return !child || (idleExitMs !== undefined && !child.killed && !eagerQueues.has(queueName))
    })
    if (toCheck.length === 0) return

    const eager = toCheck.filter(({ queueName }) =>
      eagerQueues.has(queueName) && (!startedQueues.has(queueName) || options.restartOnUnexpectedExit),
    )
    if (eager.length && spawnMode === 'shared') {
      spawnSharedWorker(eager.map(({ queueName }) => queueName))
      return
    }
    const spawnCandidates = maxSpawnsPerTick === undefined ? undefined : new Set<string>()
    function queueSpawn(queueName: string): void {
      if (spawnCandidates) spawnCandidates.add(queueName)
      else spawnQueueWorker(queueName)
    }
    for (const { queueName } of eager) queueSpawn(queueName)
    const probes = await Promise.all(
      toCheck.filter(({ queueName }) => !eagerQueues.has(queueName)).map(async ({ queueName }) => ({
        queueName,
        child: activeChildren.get(queueName),
        result: await safeProbe(queueName),
      })),
    )

    if (stopping) return

    const readySharedQueues: string[] = []
    for (const { queueName, child, result } of probes) {
      if (result?.error && result.errorMessage) logProbeError(queueName, result.errorMessage)
      if (child) {
        reapIdleChild(queueName, child, result)
        continue
      }
      if (!result || result.error || !hasQueueDemand(result)) continue
      if (spawnMode === 'shared') readySharedQueues.push(queueName)
      else queueSpawn(queueName)
    }
    if (spawnCandidates?.size && maxSpawnsPerTick !== undefined) {
      let attempts = 0
      for (let checked = 0; checked < groups.length && attempts < maxSpawnsPerTick; checked += 1) {
        const { queueName } = groups[nextSpawnIndex]
        nextSpawnIndex = (nextSpawnIndex + 1) % groups.length
        if (!spawnCandidates.has(queueName)) continue
        attempts += 1
        spawnQueueWorker(queueName)
      }
    }
    if (spawnMode === 'shared') {
      if (readySharedQueues.length > 0) {
        spawnSharedWorker(readySharedQueues)
        return
      }
      if (options.shouldStartSharedWorker) {
        try {
          if (await options.shouldStartSharedWorker()) {
            spawnSharedWorker([], true)
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          logger.warn(`[lazy-supervisor] Shared-worker start condition failed: ${message}`)
        }
      }
    }
  }

  function scheduleNext(): void {
    if (stopping) return
    pollTimer = setTimeout(() => {
      void (async () => {
        try {
          await tickOnce()
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          logger.warn(`[lazy-supervisor] Poll cycle failed: ${message}`)
        } finally {
          if (!stopping) scheduleNext()
        }
      })()
    }, options.pollMs)
    pollTimer.unref?.()
  }

  // Kick off immediately so the first probe doesn't wait one full poll interval.
  void (async () => {
    try {
      await tickOnce()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.warn(`[lazy-supervisor] Initial poll failed: ${message}`)
    } finally {
      scheduleNext()
    }
  })()

  async function close(): Promise<void> {
    if (stopping) {
      await done
      return
    }
    stopping = true
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }

    const exitWaiters: Promise<void>[] = []
    const closingChildren = new Set<ChildProcess>()
    for (const [queueName, child] of activeChildren) {
      if (closingChildren.has(child)) continue
      closingChildren.add(child)
      exitWaiters.push(
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve()
          child.once('exit', () => resolve())
        }),
      )
      terminateChild(queueName, child)
    }
    await Promise.all(exitWaiters)
    activeChildren.clear()
    if (watchPromiseResolve) {
      watchPromiseResolve()
      watchPromiseResolve = null
    }
  }

  return {
    startedQueues,
    getActiveChild: (queueName) => activeChildren.get(queueName),
    close,
    done,
  }
}
