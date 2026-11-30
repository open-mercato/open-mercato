import type { Queue, LocalQueueOptions, AsyncQueueOptions, QueueStrategyType } from './types'
import { createLocalQueue } from './strategies/local'
import { createAsyncQueue } from './strategies/async'
import { resolveBullMQConnection } from '@open-mercato/queue-provider-bullmq'
import { getRedisUrlOrThrow } from '@open-mercato/shared/lib/redis/connection'
import {
  createExternalQueueProducer,
  getRegisteredStockQueueProvider,
  isExternalQueueSelected,
  resolveQueueSelection,
} from './driver-runtime'

function mergeQueueOptions<Options extends object>(settings?: Options, explicit?: Options): Options | undefined {
  if (!settings) return explicit
  if (!explicit) return settings
  const overrides = Object.fromEntries(Object.entries(explicit).filter(([, value]) => value !== undefined))
  return { ...settings, ...overrides }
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
    const registered = getRegisteredStockQueueProvider('async')
    const merged = mergeQueueOptions(registered?.settings as AsyncQueueOptions<T> | undefined, options as AsyncQueueOptions<T>)
    return (registered?.driver.createQueue ?? createAsyncQueue)<T>(name, merged)
  }

  const registered = getRegisteredStockQueueProvider('local')
  const merged = mergeQueueOptions(registered?.settings as LocalQueueOptions<T> | undefined, options as LocalQueueOptions<T>)
  return (registered?.driver.createQueue ?? createLocalQueue)<T>(name, merged)
}

/**
 * Resolve the queue strategy from `QUEUE_STRATEGY`. Defaults to `'local'`.
 */
export function resolveQueueStrategy(): QueueStrategyType {
  return resolveQueueSelection().baseline
}

export function getQueueRedisConnectionOptions() {
  return getRegisteredStockQueueProvider('async')?.settings?.connection ?? { url: getRedisUrlOrThrow('QUEUE') }
}

export function resolveQueueRedisConnection() {
  return resolveBullMQConnection(getQueueRedisConnectionOptions())
}

export function resolveQueueStrategySetting(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.QUEUE_STRATEGY || 'local'
  return value.startsWith('npm:') ? resolveQueueSelection(env).baseline : value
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

export function createRoutedQueueProducer<T = unknown>(
  name: string,
  options?: Parameters<typeof createModuleQueue<T>>[1],
): Pick<Queue<T>, 'name' | 'enqueue'> {
  return isExternalQueueSelected(name)
    ? createExternalQueueProducer<T>(name)
    : createModuleQueue<T>(name, options)
}
