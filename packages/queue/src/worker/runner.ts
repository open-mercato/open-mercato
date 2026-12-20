import { createQueue, resolveQueueStrategy } from '../factory'
import { QueueDriverError } from '../driver'
import { closeQueueProviders, isExternalQueueSelected, startExternalQueueWorker } from '../driver-runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  getTelemetryRuntime,
  isTelemetryBackendEnabled,
  startWorkerTelemetryObservers,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { notifyWorkerRunnerStarted, withWorkerGate } from '@open-mercato/shared/lib/runtime/worker-gate'
import {
  disableDeferredShutdown,
  enableDeferredShutdown,
  runDeferredShutdownHooks,
} from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import type { Queue, JobHandler, AsyncQueueOptions, QueueStrategyType } from '../types'

const logger = createLogger('queue').child({ component: 'worker' })

/**
 * Options for running a queue worker.
 */
export type WorkerRunnerOptions<T = unknown> = {
  /** Name of the queue to process */
  queueName: string
  /** Handler function to process each job */
  handler: JobHandler<T>
  /** Redis connection options (only used for async strategy) */
  connection?: AsyncQueueOptions['connection']
  /** Number of concurrent jobs to process */
  concurrency?: number
  /** How long a job lock is held before the job counts as stalled, in ms. */
  lockDuration?: number
  /** Number of stalled-job recoveries BullMQ permits before failing a job. */
  maxStalledCount?: number
  /** Called when the queue abandons a job without running the handler. */
  onJobAbandoned?: AsyncQueueOptions['onJobAbandoned']
  /** Whether to set up graceful shutdown handlers */
  gracefulShutdown?: boolean
  /** If true, don't block - return immediately after starting processing (for multi-queue mode) */
  background?: boolean
  /** Queue strategy to use. Defaults to QUEUE_STRATEGY env var or 'local' */
  strategy?: QueueStrategyType
  onUnexpectedStop?: (error: QueueDriverError) => void
}

const managedQueues = new Set<Pick<Queue<unknown>, 'close'>>()
const managedShutdownHooks = new Set<() => Promise<void> | void>()
let shutdownHandlersRegistered = false
let shutdownInProgress = false

function unregisterShutdownHandlers(sigtermHandler: () => void, sigintHandler: () => void): void {
  process.off('SIGTERM', sigtermHandler)
  process.off('SIGINT', sigintHandler)
  shutdownHandlersRegistered = false
  disableDeferredShutdown()
}

function registerShutdownHandlers(): void {
  if (shutdownHandlersRegistered) return

  const shutdown = async (signal: string) => {
    if (shutdownInProgress) return
    shutdownInProgress = true

    logger.info('Received signal, shutting down gracefully', { signal })

    let hasError = false
    try {
      await closeManagedQueueWorkers()
    } catch (error) {
      hasError = true
      logger.error('Error during shutdown', { err: error })
    }

    // Close shared Redis/PG singletons only after in-flight jobs have finished
    // draining so draining jobs can still emit events, query pgvector, and use
    // the cache and rate limiter (#12336).
    try {
      await runDeferredShutdownHooks()
    } catch (error) {
      logger.error('Error running deferred shutdown hooks', { err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'queue', code: 'queue.deferred_shutdown_failed' })
    }

    unregisterShutdownHandlers(sigtermHandler, sigintHandler)
    shutdownInProgress = false

    // Flush buffered spans/logs before the process dies. A worker never returns
    // from run(), so bin.ts's post-run shutdownTelemetry() is unreachable on this
    // path — without this, the BatchSpanProcessor's ~5s tail is dropped on every
    // restart/redeploy. Idempotent and a no-op when telemetry is off; a flush
    // failure must not turn a clean shutdown into a failed one.
    try {
      await getTelemetryRuntime()?.shutdown()
    } catch (error) {
      logger.error('Error flushing telemetry during shutdown', { err: error })
    }

    if (!hasError) {
      logger.info('Worker closed successfully')
    }

    process.exit(hasError ? 1 : 0)
  }

  const sigtermHandler = () => {
    void shutdown('SIGTERM')
  }

  const sigintHandler = () => {
    void shutdown('SIGINT')
  }

  process.on('SIGTERM', sigtermHandler)
  process.on('SIGINT', sigintHandler)
  shutdownHandlersRegistered = true
  enableDeferredShutdown()
}

/**
 * Register a process-local service that must stop before a worker exits.
 * The returned callback removes the hook when the service is stopped early.
 */
export function registerWorkerShutdownHook(hook: () => Promise<void> | void): () => void {
  managedShutdownHooks.add(hook)
  return () => managedShutdownHooks.delete(hook)
}

export async function closeManagedQueueWorkers(): Promise<void> {
  const workers = [...managedQueues]
  managedQueues.clear()
  const hooks = [...managedShutdownHooks]
  managedShutdownHooks.clear()
  const failures: unknown[] = []
  for (const close of [...workers.map((worker) => () => worker.close()), ...hooks]) {
    try {
      await close()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, '[internal] Queue worker shutdown failed')
}

/**
 * Runs a queue worker that processes jobs continuously.
 *
 * This function:
 * 1. Creates an async queue instance
 * 2. Starts a BullMQ worker
 * 3. Sets up graceful shutdown on SIGTERM/SIGINT
 * 4. Keeps the process running until shutdown
 *
 * @template T - The job payload type
 * @param options - Worker configuration
 *
 * @example
 * ```typescript
 * import { runWorker } from '@open-mercato/queue/worker'
 *
 * await runWorker({
 *   queueName: 'events',
 *   handler: async (job, ctx) => {
 *     console.log(`Processing ${ctx.jobId}:`, job.payload)
 *   },
 *   connection: { url: process.env.REDIS_URL },
 *   concurrency: 5,
 * })
 * ```
 */
export async function runWorker<T = unknown>(
  options: WorkerRunnerOptions<T>
): Promise<void> {
  const {
    queueName,
    handler,
    connection,
    concurrency = 1,
    lockDuration,
    maxStalledCount,
    onJobAbandoned,
    gracefulShutdown = true,
    background = false,
    strategy: strategyOption,
    onUnexpectedStop,
  } = options

  // Worker processes don't run Next's instrumentation hook, so initialize
  // telemetry here — this is the single bootstrap every standalone worker passes
  // through. Import the telemetry package only for an explicit enabled backend;
  // with the default/unset backend the worker never evaluates the package.
  if (!getTelemetryRuntime() && isTelemetryBackendEnabled()) {
    const { initTelemetry } = await import('@open-mercato/telemetry')
    await initTelemetry()
  }

  if (typeof startWorkerTelemetryObservers === 'function') {
    await startWorkerTelemetryObservers()
  }

  if (strategyOption === undefined && isExternalQueueSelected(queueName)) {
    notifyWorkerRunnerStarted({ kind: 'worker', queueName })
    const guarded = withWorkerGate({ kind: 'worker', queueName }, handler)
    const consumer = await startExternalQueueWorker(queueName, guarded, { concurrency })
    if (!consumer) throw new QueueDriverError('not_ready', { queueName })
    let closing = false
    const close = async () => {
      closing = true
      await consumer.close({ signal: AbortSignal.timeout(10_000) })
    }
    if (gracefulShutdown) {
      managedQueues.add({ close })
      managedShutdownHooks.add(closeQueueProviders)
      registerShutdownHandlers()
    }
    logger.info('Worker running', { concurrency, queueName, strategy: 'npm' })
    const stopped = consumer.stopped.then(() => {
      if (!closing) throw new QueueDriverError('unavailable', { queueName })
    })
    if (background) {
      void stopped.catch(() => {
        if (closing) return
        const error = new QueueDriverError('unavailable', { queueName })
        logger.error('Queue provider consumer stopped', { queueName, err: error })
        getTelemetryRuntime()?.reportError(error, { module: 'queue', code: 'queue.provider_consumer_stopped' })
        onUnexpectedStop?.(error)
      })
      return
    }
    try {
      await stopped
    } catch (error) {
      await Promise.allSettled([close(), closeQueueProviders()])
      throw error
    }
    return
  }

  const strategy = strategyOption ?? resolveQueueStrategy()

  logger.info('Starting worker for queue', { queueName, strategy })

  const queue = createQueue<T>(queueName, strategy, {
    connection,
    concurrency,
    lockDuration,
    maxStalledCount,
    onJobAbandoned,
  })

  // Set up graceful shutdown
  if (gracefulShutdown) {
    managedQueues.add(queue as Queue<unknown>)
    registerShutdownHandlers()
  }

  // Start processing. With no worker gate registered the wrapper only forwards the call;
  // a registered gate (e.g. a maintenance window) parks claimed jobs before they execute
  // and counts executing jobs as in flight. The runner is announced first: the local strategy's
  // process() awaits its first batch, which a paused gate parks until the window ends.
  notifyWorkerRunnerStarted({ kind: 'worker', queueName })
  await queue.process(withWorkerGate({ kind: 'worker', queueName }, handler))

  logger.info('Worker running', { concurrency })

  if (background) {
    // Return immediately for multi-queue mode
    return
  }

  logger.info('Press Ctrl+C to stop')

  // Keep the process alive (single-queue mode)
  await new Promise(() => {
    // This promise never resolves, keeping the worker running
  })
}

/**
 * Creates a worker handler that routes jobs to specific handlers based on job type.
 *
 * @template T - Base job payload type (must include a 'type' field)
 * @param handlers - Map of job types to their handlers
 *
 * @example
 * ```typescript
 * const handler = createRoutedHandler({
 *   'user.created': async (job) => { ... },
 *   'order.placed': async (job) => { ... },
 * })
 *
 * await runWorker({ queueName: 'events', handler })
 * ```
 */
export function createRoutedHandler<T extends { type: string }>(
  handlers: Record<string, JobHandler<T>>
): JobHandler<T> {
  return async (job, ctx) => {
    const type = job.payload.type
    const handler = handlers[type]

    if (!handler) {
      logger.warn('No handler registered for job type', { type })
      return
    }

    await handler(job, ctx)
  }
}
