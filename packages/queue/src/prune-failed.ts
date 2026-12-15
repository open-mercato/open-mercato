import {
  resolvePruneFailedRetentionHours,
} from '@open-mercato/queue-provider-kit/failed-retention'
import { discoverAsyncQueuesWithFailedJobs } from '@open-mercato/queue-provider-bullmq'
import { discoverLocalQueueNames } from '@open-mercato/queue-provider-local'
import { QueueDriverError } from './driver'
import {
  getRegisteredDefaultQueueProviderOptions,
  isExternalQueueSelected,
} from './driver-runtime'
import { createQueue, resolveQueueStrategy } from './factory'
import type {
  PruneFailedOptions,
  PruneFailedResult,
  QueueStrategyType,
  RedisConnectionOptions,
} from './types'

export type PruneFailedQueueOptions = PruneFailedOptions & {
  /** Override active queue strategy (defaults to `resolveQueueStrategy()`). */
  strategy?: QueueStrategyType
  /** Override Redis connection for async strategy. */
  connection?: RedisConnectionOptions
  /** Override base directory for local strategy. */
  baseDir?: string
}

export type PruneFailedQueuesOptions = PruneFailedQueueOptions & {
  /** Target a single queue by name (mutually exclusive with `all`). */
  queueName?: string
  /** Target all discovered queues (registered workers plus storage-discovered quiet/retired queues). */
  all?: boolean
  /** Known queue names from module worker discovery. */
  knownQueueNames?: readonly string[]
}

export type PruneFailedSkippedOutcome = {
  queue: string
  skipped: true
  reason: 'external_provider_unsupported' | 'unsupported_operation'
}

export type PruneFailedPrunedOutcome = PruneFailedResult & {
  skipped: false
}

export type PruneFailedQueueOutcome = PruneFailedPrunedOutcome | PruneFailedSkippedOutcome

export type PruneFailedQueuesReport = {
  strategy: QueueStrategyType
  retentionHours: number | null
  dryRun: boolean
  queues: PruneFailedQueueOutcome[]
  totalScanned: number
  totalEligible: number
  totalRemoved: number
  totalSkippedUnacknowledgedAbandoned: number
  skippedQueues: number
}

/**
 * Applies failed-job / quarantine retention to a single queue without starting any worker or handler.
 * Throws `QueueDriverError('unsupported_operation')` when the queue is routed to an external provider
 * or backed by a driver that does not implement `pruneFailed`.
 */
export async function pruneFailedQueue(
  queueName: string,
  options?: PruneFailedQueueOptions,
): Promise<PruneFailedResult> {
  if (!queueName || !queueName.trim()) {
    throw new Error('[internal] Queue name is required')
  }
  if (options?.strategy === undefined && isExternalQueueSelected(queueName)) {
    throw new QueueDriverError('unsupported_operation', { queueName })
  }

  const strategy = options?.strategy ?? resolveQueueStrategy()
  const queue = strategy === 'async'
    ? createQueue(queueName, 'async', options?.connection ? { connection: options.connection } : undefined)
    : createQueue(queueName, 'local', options?.baseDir ? { baseDir: options.baseDir } : undefined)

  try {
    if (typeof queue.pruneFailed !== 'function') {
      throw new QueueDriverError('unsupported_operation', { queueName })
    }
    return await queue.pruneFailed({
      dryRun: options?.dryRun,
      retentionHours: options?.retentionHours,
      now: options?.now,
      maxScan: options?.maxScan,
      timeBudgetMs: options?.timeBudgetMs,
    })
  } finally {
    await queue.close()
  }
}

/**
 * Standalone entry point behind `mercato queue prune-failed [--queue <name> | --all] [--dry-run]`.
 * Reaches quiet and retired queues without starting any worker handlers, and keeps unsupported
 * external providers compatible (rejecting explicit single-queue calls; skipping in `--all` sweeps).
 */
export async function pruneFailedQueues(
  options: PruneFailedQueuesOptions = {},
): Promise<PruneFailedQueuesReport> {
  if (options.queueName && options.all) {
    throw new Error('[internal] Cannot combine queueName and all')
  }

  const strategy = options.strategy ?? resolveQueueStrategy()
  const retentionHours = resolvePruneFailedRetentionHours(options.retentionHours)
  const dryRun = options.dryRun === true

  if (options.queueName) {
    const result = await pruneFailedQueue(options.queueName, {
      ...options,
      retentionHours,
    })
    return {
      strategy,
      retentionHours: result.retentionHours,
      dryRun,
      queues: [{ ...result, skipped: false }],
      totalScanned: result.scanned,
      totalEligible: result.eligible,
      totalRemoved: result.removed,
      totalSkippedUnacknowledgedAbandoned: result.skippedUnacknowledgedAbandoned,
      skippedQueues: 0,
    }
  }

  if (retentionHours === null) {
    return {
      strategy,
      retentionHours: null,
      dryRun,
      queues: [],
      totalScanned: 0,
      totalEligible: 0,
      totalRemoved: 0,
      totalSkippedUnacknowledgedAbandoned: 0,
      skippedQueues: 0,
    }
  }

  const candidates = new Set<string>(
    (options.knownQueueNames ?? []).filter((name) => typeof name === 'string' && name.trim().length > 0),
  )

  if (strategy === 'async') {
    const defaultSettings = getRegisteredDefaultQueueProviderOptions('async')?.settings
    const discovered = await discoverAsyncQueuesWithFailedJobs({
      connection: options.connection ?? defaultSettings?.connection,
    })
    for (const queueName of discovered) candidates.add(queueName)
  } else {
    const defaultSettings = getRegisteredDefaultQueueProviderOptions('local')?.settings
    const discovered = await discoverLocalQueueNames({
      baseDir: options.baseDir ?? defaultSettings?.baseDir,
    })
    for (const queueName of discovered) candidates.add(queueName)
  }

  const orderedQueues = [...candidates].sort((left, right) => left.localeCompare(right))
  const outcomes: PruneFailedQueueOutcome[] = []
  let totalScanned = 0
  let totalEligible = 0
  let totalRemoved = 0
  let totalSkippedUnacknowledgedAbandoned = 0
  let skippedQueues = 0

  for (const queueName of orderedQueues) {
    if (options.strategy === undefined && isExternalQueueSelected(queueName)) {
      outcomes.push({ queue: queueName, skipped: true, reason: 'external_provider_unsupported' })
      skippedQueues += 1
      continue
    }

    try {
      const result = await pruneFailedQueue(queueName, {
        ...options,
        strategy,
        retentionHours,
      })
      outcomes.push({ ...result, skipped: false })
      totalScanned += result.scanned
      totalEligible += result.eligible
      totalRemoved += result.removed
      totalSkippedUnacknowledgedAbandoned += result.skippedUnacknowledgedAbandoned
    } catch (error) {
      if (error instanceof QueueDriverError && error.code === 'unsupported_operation') {
        outcomes.push({ queue: queueName, skipped: true, reason: 'unsupported_operation' })
        skippedQueues += 1
        continue
      }
      throw error
    }
  }

  return {
    strategy,
    retentionHours,
    dryRun,
    queues: outcomes,
    totalScanned,
    totalEligible,
    totalRemoved,
    totalSkippedUnacknowledgedAbandoned,
    skippedQueues,
  }
}
