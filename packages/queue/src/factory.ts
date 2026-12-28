import type { Queue, LocalQueueOptions, AsyncQueueOptions, QueueJobScope, PruneFailedOptions, QueueOptions, QueueStrategyType } from './types'
import { createLocalQueue } from './strategies/local'
import { createAsyncQueue } from './strategies/async'
import { resolveBullMQConnection } from '@open-mercato/queue-provider-bullmq'
import { getRedisUrlOrThrow } from '@open-mercato/shared/lib/redis/connection'
import { QueueDriverError, QueueProducerRouteError } from './driver'
import { QueueIntrospectionUnavailableError } from './introspection'
import {
  createExternalQueueProducer,
  getRegisteredDefaultQueueProvider,
  getRegisteredDefaultQueueProviderOptions,
  isExternalQueueSelected,
  loadRegisteredDefaultQueueProvider,
  resolveQueueSelection,
} from './driver-runtime'

function mergeQueueOptions<Options extends object>(settings?: Options, explicit?: Options): Options | undefined {
  if (!settings) return explicit
  if (!explicit) return settings
  const overrides = Object.fromEntries(Object.entries(explicit).filter(([, value]) => value !== undefined))
  return { ...settings, ...overrides }
}

function createLazyDefaultQueue<T, Strategy extends QueueStrategyType>(
  name: string,
  strategy: Strategy,
  options?: QueueOptions<Strategy, T>,
): Queue<T> {
  let resolved: Queue<T> | undefined
  let pending: Promise<Queue<T>> | undefined
  let closing: Promise<void> | undefined
  let closeGeneration = 0
  const open = () => {
    pending ??= loadRegisteredDefaultQueueProvider(strategy).then((registration) => {
      if (!registration) throw new QueueDriverError('not_registered', { queueName: name })
      resolved = registration.driver.createQueue<T>(name, options)
      return resolved
    })
    return pending
  }
  const use = <Result>(operation: (queue: Queue<T>) => Promise<Result>): Promise<Result> => {
    if (resolved && !closing) return operation(resolved)
    const generation = closeGeneration
    const ready = closing ? closing.then(open) : open()
    return ready.then((queue) => {
      if (generation !== closeGeneration) throw new QueueDriverError('unavailable', { queueName: name })
      return operation(queue)
    })
  }
  return {
    name,
    strategy,
    enqueue: (data, enqueueOptions) => use((queue) => queue.enqueue(data, enqueueOptions)),
    process: (handler, processOptions) => use((queue) => queue.process(handler, processOptions)),
    clear: () => use((queue) => queue.clear()),
    get removeQueuedJobsByScope() {
      if (resolved && !resolved.removeQueuedJobsByScope) return undefined
      return (scope: QueueJobScope) => use(async (queue) => {
        if (!queue.removeQueuedJobsByScope) throw new QueueDriverError('unsupported_operation', { queueName: name })
        return queue.removeQueuedJobsByScope(scope)
      })
    },
    get pruneFailed() {
      if (resolved && !resolved.pruneFailed) return undefined
      return (pruneOptions?: PruneFailedOptions) => use(async (queue) => {
        if (!queue.pruneFailed) throw new QueueDriverError('unsupported_operation', { queueName: name })
        return queue.pruneFailed(pruneOptions)
      })
    },
    close: () => {
      if (!pending) return Promise.resolve()
      if (!closing) {
        if (!resolved) closeGeneration += 1
        closing = pending.then((queue) => queue.close(), () => undefined).finally(() => { closing = undefined })
      }
      return closing
    },
    getJobCounts: () => use((queue) => queue.getJobCounts()),
    get getFailedJobsSummary() {
      if (resolved ? !resolved.getFailedJobsSummary : strategy === 'local') return undefined
      return (limit: number, offset?: number, opts?: { type?: string }) => use(async (queue) => {
        if (!queue.getFailedJobsSummary) throw new QueueIntrospectionUnavailableError()
        return queue.getFailedJobsSummary(limit, offset, opts)
      })
    },
    get getProcessingStats() {
      if (resolved && !resolved.getProcessingStats) return undefined
      return (opts?: Parameters<NonNullable<Queue<T>['getProcessingStats']>>[0]) => use(async (queue) => {
        if (!queue.getProcessingStats) throw new QueueIntrospectionUnavailableError()
        return queue.getProcessingStats(opts)
      })
    },
    get getInFlightJobsSummary() {
      if (resolved && !resolved.getInFlightJobsSummary) return undefined
      return (opts: Parameters<NonNullable<Queue<T>['getInFlightJobsSummary']>>[0]) => use(async (queue) => {
        if (!queue.getInFlightJobsSummary) throw new QueueIntrospectionUnavailableError()
        return queue.getInFlightJobsSummary(opts)
      })
    },
    get getRecentJobs() {
      if (resolved && !resolved.getRecentJobs) return undefined
      return (opts: Parameters<NonNullable<Queue<T>['getRecentJobs']>>[0]) => use(async (queue) => {
        if (!queue.getRecentJobs) throw new QueueIntrospectionUnavailableError()
        return queue.getRecentJobs(opts)
      })
    },
  }
}

/**
 * Creates a queue instance with the specified strategy.
 *
 * @template T - The payload type for jobs in this queue
 * @param name - Unique name for the queue
 * @param strategy - Queue strategy: 'local' for file-based, 'async' for BullMQ
 * @param options - Strategy-specific options
 * @returns A Queue instance
 *
 * @example
 * ```typescript
 * // Local file-based queue
 * const localQueue = createQueue<MyJobData>('my-queue', 'local')
 *
 * // BullMQ-based queue
 * const asyncQueue = createQueue<MyJobData>('my-queue', 'async', {
 *   connection: { url: 'redis://localhost:6379' },
 *   concurrency: 5
 * })
 * ```
 */
export function createQueue<T = unknown>(
  name: string,
  strategy: 'local',
  options?: LocalQueueOptions<T>
): Queue<T>

export function createQueue<T = unknown>(
  name: string,
  strategy: 'async',
  options?: AsyncQueueOptions<T>
): Queue<T>

// General overload for dynamic strategy (union type)
export function createQueue<T = unknown>(
  name: string,
  strategy: 'local' | 'async',
  options?: LocalQueueOptions<T> | AsyncQueueOptions<T>
): Queue<T>

export function createQueue<T = unknown>(
  name: string,
  strategy: 'local' | 'async',
  options?: LocalQueueOptions<T> | AsyncQueueOptions<T>
): Queue<T> {
  if (strategy === 'async') {
    const registration = getRegisteredDefaultQueueProviderOptions('async')
    const merged = mergeQueueOptions(registration?.settings as AsyncQueueOptions<T> | undefined, options as AsyncQueueOptions<T>)
    const loaded = getRegisteredDefaultQueueProvider('async')
    if (loaded) return loaded.driver.createQueue<T>(name, merged)
    if (!registration) return createAsyncQueue<T>(name, merged)
    const connection = merged?.connection?.url || merged?.connection?.host
      ? merged.connection
      : { url: getRedisUrlOrThrow('QUEUE') }
    resolveBullMQConnection(connection)
    return createLazyDefaultQueue<T, 'async'>(name, 'async', { ...merged, connection })
  }

  const registration = getRegisteredDefaultQueueProviderOptions('local')
  const merged = mergeQueueOptions(registration?.settings as LocalQueueOptions<T> | undefined, options as LocalQueueOptions<T>)
  const loaded = getRegisteredDefaultQueueProvider('local')
  if (loaded) return loaded.driver.createQueue<T>(name, merged)
  return registration ? createLazyDefaultQueue<T, 'local'>(name, 'local', merged) : createLocalQueue<T>(name, merged)
}

/**
 * Resolve the queue strategy from `QUEUE_STRATEGY`. Defaults to `'local'`.
 */
export function resolveQueueStrategy(): QueueStrategyType {
  return resolveQueueSelection().baseline
}

export function getQueueRedisConnectionOptions() {
  return getRegisteredDefaultQueueProviderOptions('async')?.settings?.connection ?? { url: getRedisUrlOrThrow('QUEUE') }
}

export function resolveQueueRedisConnection() {
  return resolveBullMQConnection(getQueueRedisConnectionOptions())
}

export function resolveQueueStrategySetting(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.QUEUE_STRATEGY || 'local'
  return value.startsWith('npm:') ? resolveQueueSelection(env).baseline : value
}

function createBaselineModuleQueue<T = unknown>(
  name: string,
  options?: Pick<
    AsyncQueueOptions<T>,
    'attempts' | 'concurrency' | 'lockDuration' | 'maxStalledCount' | 'onJobAbandoned' | 'coalesceBy'
  >,
): Queue<T> {
  const strategy = resolveQueueStrategy()
  if (strategy === 'async') {
    return createQueue<T>(name, 'async', {
      concurrency: options?.concurrency,
      attempts: options?.attempts,
      lockDuration: options?.lockDuration,
      maxStalledCount: options?.maxStalledCount,
      onJobAbandoned: options?.onJobAbandoned,
      coalesceBy: options?.coalesceBy,
    })
  }
  // The local strategy runs the handler in-process, so there is no queue that could outlive it and
  // abandon a job — `onJobAbandoned` has nothing to report and is deliberately not forwarded.
  return createQueue<T>(name, 'local', { concurrency: options?.concurrency, coalesceBy: options?.coalesceBy })
}

/**
 * Create a module-owned queue using the strategy declared in `QUEUE_STRATEGY`.
 *
 * - When `QUEUE_STRATEGY=async`, builds a BullMQ queue and resolves the
 *   Redis URL via `getRedisUrlOrThrow('QUEUE')` so missing config fails loudly.
 * - Otherwise builds a local file-based queue.
 *
 * Replaces the boilerplate `process.env.QUEUE_STRATEGY === 'async' ? ... : ...`
 * pattern that every module queue helper used to repeat. Concurrency applies
 * to both strategies so the same number means the same thing in dev and prod.
 *
 * `enqueue` throws `QueueProducerRouteError` when `QUEUE_ROUTES` sends this queue
 * to an external driver; publish such a queue with `createRoutedQueueProducer`.
 *
 * @example
 * ```typescript
 * export function getDataSyncQueue(name: string) {
 *   return createModuleQueue<MyJob>(name, { concurrency: 5 })
 * }
 * ```
 */
export function createModuleQueue<T = unknown>(
  name: string,
  options?: Pick<
    AsyncQueueOptions<T>,
    'attempts' | 'concurrency' | 'lockDuration' | 'maxStalledCount' | 'onJobAbandoned' | 'coalesceBy'
  >,
): Queue<T> {
  const queue = createBaselineModuleQueue<T>(name, options)
  const enqueue = queue.enqueue.bind(queue)
  return Object.assign(queue, {
    enqueue: async (...args: Parameters<Queue<T>['enqueue']>) => {
      if (isExternalQueueSelected(name)) throw new QueueProducerRouteError(name)
      return enqueue(...args)
    },
  })
}

export function createRoutedQueueProducer<T = unknown>(
  name: string,
  options?: Parameters<typeof createModuleQueue<T>>[1],
): Pick<Queue<T>, 'name' | 'enqueue'> {
  return isExternalQueueSelected(name)
    ? createExternalQueueProducer<T>(name)
    : createModuleQueue<T>(name, options)
}
